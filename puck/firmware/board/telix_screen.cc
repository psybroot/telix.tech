// Telix screen for the Telix Puck. MIT, Psybr Ltd. Built into the xiaozhi-esp32 firmware (MIT).
#include "telix_screen.h"

#include "board.h"
#include "display.h"
#include "settings.h"

#include <cJSON.h>
#include <esp_log.h>

#include <cmath>
#include <cstring>
#include <type_traits>
#include <utility>

#define TAG "TelixScreen"

namespace {
constexpr uint32_t kGreen = 0x00FF66;
constexpr uint32_t kAmber = 0xFFB020;
constexpr uint32_t kInk = 0xEEF2F4;
constexpr uint32_t kMuted = 0xA3AFB9;
constexpr uint32_t kVoid = 0x07090B;
constexpr int kSize = 466;               // round AMOLED, 466 x 466
constexpr int kCenter = kSize / 2;
constexpr int kMaxDevices = 8;           // placed on the map; the title counts them all
constexpr TickType_t kRefresh = pdMS_TO_TICKS(30000);
constexpr size_t kMaxBody = 4096;

lv_obj_t* Dot(lv_obj_t* parent, int x, int y, int r, uint32_t color, bool hollow) {
    lv_obj_t* d = lv_obj_create(parent);
    lv_obj_remove_style_all(d);
    lv_obj_set_size(d, r * 2, r * 2);
    lv_obj_set_pos(d, x - r, y - r);
    lv_obj_set_style_radius(d, LV_RADIUS_CIRCLE, 0);
    if (hollow) {
        lv_obj_set_style_border_width(d, 2, 0);
        lv_obj_set_style_border_color(d, lv_color_hex(color), 0);
        lv_obj_set_style_border_opa(d, LV_OPA_70, 0);
    } else {
        lv_obj_set_style_bg_color(d, lv_color_hex(color), 0);
        lv_obj_set_style_bg_opa(d, LV_OPA_COVER, 0);
    }
    lv_obj_remove_flag(d, LV_OBJ_FLAG_CLICKABLE);
    return d;
}

// ReadAll() returns a string in some versions of the network library and a result in others.
template <class T>
std::string AsString(T&& v) {
    if constexpr (std::is_convertible_v<T, std::string>) {
        return std::string(std::forward<T>(v));
    } else {
        return v ? std::string(*v) : std::string();
    }
}

lv_obj_t* Label(lv_obj_t* parent, const lv_font_t* font, uint32_t color, const char* text) {
    lv_obj_t* l = lv_label_create(parent);
    if (font) lv_obj_set_style_text_font(l, font, 0);
    lv_obj_set_style_text_color(l, lv_color_hex(color), 0);
    lv_label_set_text(l, text);
    return l;
}
}  // namespace

void TelixScreen::Create(lv_obj_t* parent, const lv_font_t* font) {
    font_ = font;
    lines_.reserve(32);

    layer_ = lv_obj_create(parent);
    lv_obj_remove_style_all(layer_);
    lv_obj_set_size(layer_, kSize, kSize);
    lv_obj_set_style_bg_color(layer_, lv_color_hex(kVoid), 0);
    lv_obj_set_style_bg_opa(layer_, LV_OPA_COVER, 0);
    lv_obj_remove_flag(layer_, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(layer_, LV_OBJ_FLAG_HIDDEN);

    map_ = lv_obj_create(layer_);
    lv_obj_remove_style_all(map_);
    lv_obj_set_size(map_, kSize, kSize);
    lv_obj_remove_flag(map_, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(map_, LV_OBJ_FLAG_CLICKABLE);

    title_ = Label(layer_, font_, kGreen, "TELIX");
    lv_obj_align(title_, LV_ALIGN_TOP_MID, 0, 58);
    footer_ = Label(layer_, font_, kMuted, "connecting...");
    lv_obj_align(footer_, LV_ALIGN_BOTTOM_MID, 0, -58);

    // Swipes reach the screen whatever is under the finger.
    lv_obj_add_event_cb(parent, OnGesture, LV_EVENT_GESTURE, this);
    lv_obj_add_event_cb(layer_, OnGesture, LV_EVENT_GESTURE, this);

    Status empty;
    Render(empty);
    xTaskCreate(TaskMain, "telix_screen", 8192, this, 2, &task_);
}

void TelixScreen::OnGesture(lv_event_t* e) {
    auto* self = static_cast<TelixScreen*>(lv_event_get_user_data(e));
    lv_indev_t* indev = lv_indev_active();
    if (!indev) return;
    lv_dir_t dir = lv_indev_get_gesture_dir(indev);
    if (dir != LV_DIR_LEFT && dir != LV_DIR_RIGHT) return;
    // Already inside an LVGL event: the display lock is held.
    bool show = !self->visible_;
    self->visible_ = show;
    if (show) {
        lv_obj_remove_flag(self->layer_, LV_OBJ_FLAG_HIDDEN);
        lv_obj_move_foreground(self->layer_);
        if (self->task_) xTaskNotifyGive(self->task_);
    } else {
        lv_obj_add_flag(self->layer_, LV_OBJ_FLAG_HIDDEN);
    }
    lv_indev_wait_release(indev);
}

void TelixScreen::Show(bool show) {
    auto* display = Board::GetInstance().GetDisplay();
    {
        DisplayLockGuard lock(display);
        visible_ = show;
        if (show) {
            lv_obj_remove_flag(layer_, LV_OBJ_FLAG_HIDDEN);
            lv_obj_move_foreground(layer_);
        } else {
            lv_obj_add_flag(layer_, LV_OBJ_FLAG_HIDDEN);
        }
    }
    if (show && task_) xTaskNotifyGive(task_);
}

// https://host:port/<secret>/xiaozhi/ota/  ->  https://host:port/<secret>/telix/status.json
std::string TelixScreen::StatusUrl() {
    Settings settings("wifi", false);
    std::string ota = settings.GetString("ota_url");
    size_t scheme = ota.find("://");
    if (scheme == std::string::npos) return "";
    size_t host_end = ota.find('/', scheme + 3);
    if (host_end == std::string::npos) return "";
    size_t secret_end = ota.find('/', host_end + 1);
    if (secret_end == std::string::npos || secret_end == host_end + 1) return "";
    return ota.substr(0, secret_end + 1) + "telix/status.json";
}

bool TelixScreen::Fetch(Status& out) {
    std::string url = StatusUrl();
    if (url.empty()) {
        ESP_LOGW(TAG, "no check-in address saved; can't find the status");
        return false;
    }
    auto* network = Board::GetInstance().GetNetwork();
    if (!network) return false;
    auto http = network->CreateHttp(0);
    if (!http->Open("GET", url)) {
        ESP_LOGW(TAG, "status: can't connect");
        return false;
    }
    auto status = http->GetStatusCode();
    int code = status ? *status : -1;
    std::string body = code == 200 ? AsString(http->ReadAll()) : std::string();
    http->Close();
    if (code != 200 || body.empty() || body.size() > kMaxBody) {
        ESP_LOGW(TAG, "status: HTTP %d, %u bytes", code, (unsigned)body.size());
        return false;
    }
    cJSON* root = cJSON_Parse(body.c_str());
    if (!root) return false;
    auto str = [](cJSON* o, const char* k) {
        cJSON* v = cJSON_GetObjectItem(o, k);
        return cJSON_IsString(v) ? std::string(v->valuestring) : std::string();
    };
    auto num = [](cJSON* o, const char* k) {
        cJSON* v = cJSON_GetObjectItem(o, k);
        return cJSON_IsNumber(v) ? v->valueint : 0;
    };
    auto flag = [](cJSON* o, const char* k) { return cJSON_IsTrue(cJSON_GetObjectItem(o, k)); };
    out.name = str(root, "name").substr(0, 24);
    out.links = num(root, "links");
    out.online = num(root, "online");
    out.total = num(root, "total");
    cJSON* devices = cJSON_GetObjectItem(root, "devices");
    if (cJSON_IsArray(devices)) {
        cJSON* d = nullptr;
        cJSON_ArrayForEach(d, devices) {
            if ((int)out.devices.size() >= kMaxDevices + 1) break;
            Device dev;
            dev.name = str(d, "name").substr(0, 16);
            dev.online = flag(d, "online");
            dev.me = flag(d, "me");
            dev.ai = flag(d, "ai");
            out.devices.push_back(dev);
        }
    }
    cJSON_Delete(root);
    out.ok = true;
    return true;
}

void TelixScreen::TaskMain(void* arg) {
    auto* self = static_cast<TelixScreen*>(arg);
    vTaskDelay(pdMS_TO_TICKS(15000));   // let Wi-Fi and the check-in finish first
    bool first = true;
    while (true) {
        if (first || self->visible_) {
            Status s;
            self->Fetch(s);
            auto* display = Board::GetInstance().GetDisplay();
            DisplayLockGuard lock(display);
            self->Render(s);
            first = false;
        }
        ulTaskNotifyTake(pdTRUE, kRefresh);
    }
}

void TelixScreen::Render(const Status& s) {
    lv_obj_clean(map_);
    lines_.clear();

    auto line = [&](int x1, int y1, int x2, int y2, uint32_t color, lv_opa_t opa, int width) {
        if (lines_.size() == lines_.capacity()) return;   // never reallocate under live lines
        lines_.push_back({lv_point_precise_t{(lv_value_precise_t)x1, (lv_value_precise_t)y1},
                          lv_point_precise_t{(lv_value_precise_t)x2, (lv_value_precise_t)y2}});
        lv_obj_t* l = lv_line_create(map_);
        lv_line_set_points(l, lines_.back().data(), 2);
        lv_obj_set_style_line_color(l, lv_color_hex(color), 0);
        lv_obj_set_style_line_opa(l, opa, 0);
        lv_obj_set_style_line_width(l, width, 0);
    };

    // The web: six spokes and three rings, no outer frame (as on telix.tech).
    const int spokes = 6;
    const float r_out = 170.0f;
    for (int i = 0; i < spokes; i++) {
        float a = (float)M_PI * 2 * i / spokes - (float)M_PI / 2;
        line(kCenter, kCenter, kCenter + (int)(cosf(a) * r_out), kCenter + (int)(sinf(a) * r_out), kGreen, LV_OPA_30, 1);
    }
    for (float rr : {57.0f, 113.0f, 170.0f}) {
        for (int i = 0; i < spokes; i++) {
            float a0 = (float)M_PI * 2 * i / spokes - (float)M_PI / 2;
            float a1 = (float)M_PI * 2 * (i + 1) / spokes - (float)M_PI / 2;
            line(kCenter + (int)(cosf(a0) * rr), kCenter + (int)(sinf(a0) * rr),
                 kCenter + (int)(cosf(a1) * rr), kCenter + (int)(sinf(a1) * rr), kGreen, LV_OPA_20, 1);
        }
    }

    // Other devices on an inner ring, threads to the hub for the ones online.
    std::vector<const Device*> others;
    for (auto& d : s.devices) {
        if (!d.me && (int)others.size() < kMaxDevices) others.push_back(&d);
    }
    const float r_dev = 128.0f;
    for (size_t i = 0; i < others.size(); i++) {
        float a = (float)M_PI * 2 * i / (others.empty() ? 1 : others.size()) - (float)M_PI / 2 - 0.35f;
        int x = kCenter + (int)(cosf(a) * r_dev), y = kCenter + (int)(sinf(a) * r_dev);
        const Device& d = *others[i];
        if (d.online) line(kCenter, kCenter, x, y, kGreen, LV_OPA_COVER, 2);
        Dot(map_, x, y, d.online ? 8 : 6, d.online ? kGreen : kMuted, false);
        lv_obj_t* name = Label(map_, font_, d.online ? kInk : kMuted, d.name.c_str());
        lv_obj_set_style_transform_scale(name, 160, 0);   // about 60% of the face font
        lv_obj_update_layout(name);
        int w = lv_obj_get_width(name) * 160 / 256;
        lv_obj_set_pos(name, x - w / 2, y + (sinf(a) < 0 ? -40 : 12));
    }

    // This node at the hub; amber anchor sockets on the spoke tips.
    Dot(map_, kCenter, kCenter, 11, kGreen, false);
    for (int i = 0; i < spokes; i++) {
        float a = (float)M_PI * 2 * i / spokes - (float)M_PI / 2;
        Dot(map_, kCenter + (int)(cosf(a) * r_out), kCenter + (int)(sinf(a) * r_out), 5, kAmber, true);
    }

    char buf[64];
    if (s.ok) {
        snprintf(buf, sizeof buf, "%s  %d/%d ONLINE", s.name.empty() ? "TELIX" : s.name.c_str(), s.online, s.total);
        lv_label_set_text(title_, buf);
        snprintf(buf, sizeof buf, "%d threads", s.links);
        lv_label_set_text(footer_, buf);
        lv_obj_set_style_text_color(footer_, lv_color_hex(kMuted), 0);
    } else {
        lv_label_set_text(title_, "TELIX");
        lv_label_set_text(footer_, "home node not reached");
        lv_obj_set_style_text_color(footer_, lv_color_hex(kAmber), 0);
    }
    lv_obj_align(title_, LV_ALIGN_TOP_MID, 0, 58);
    lv_obj_align(footer_, LV_ALIGN_BOTTOM_MID, 0, -58);
}
