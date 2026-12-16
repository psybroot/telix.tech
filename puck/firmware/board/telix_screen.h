// Telix screen for the Telix Puck: a live map of the owner's Telix network.
//
// A full-screen layer above the xiaozhi face, hidden at start. Swipe left or right to
// show or hide it. While it's shown (and once at start) a background task reads a small
// JSON summary that the home node publishes next to the Puck's check-in address:
//   https://<host>:<port>/<secret>/telix/status.json   (puck/server/telix-puck-status)
// The address is worked out from the check-in (OTA) address already saved in the Puck,
// so there's nothing new to configure. Voice keeps working underneath.
#pragma once

#include <lvgl.h>

#include <array>
#include <atomic>
#include <string>
#include <vector>

#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

class TelixScreen {
public:
    void Create(lv_obj_t* parent, const lv_font_t* font);
    void Show(bool show);   // any task; takes the display lock itself
    bool visible() const { return visible_; }

private:
    struct Device {
        std::string name;
        bool online = false;
        bool me = false;
        bool ai = false;
    };
    struct Status {
        bool ok = false;
        std::string name;
        int links = 0;
        int online = 0;
        int total = 0;
        std::vector<Device> devices;
    };

    static void OnGesture(lv_event_t* e);
    static void TaskMain(void* arg);
    std::string StatusUrl();
    bool Fetch(Status& out);
    void Render(const Status& s);   // caller holds the display lock

    lv_obj_t* layer_ = nullptr;
    lv_obj_t* map_ = nullptr;
    lv_obj_t* title_ = nullptr;
    lv_obj_t* footer_ = nullptr;
    const lv_font_t* font_ = nullptr;
    std::vector<std::array<lv_point_precise_t, 2>> lines_;   // stable storage for lv_line points
    std::atomic<bool> visible_{false};
    TaskHandle_t task_ = nullptr;
};
