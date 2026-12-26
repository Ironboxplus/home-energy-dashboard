/* speedgrid.h -- frame selection for N-times playback (PLAN_PLAYBACK_SPEED.md).
 *
 * The source is read N times faster than real time. The output must stay on
 * the normal fps grid in WALL time, so a decoded frame is kept only when its
 * source timestamp reaches the next grid point (grid step = N / fps of source
 * time), and its output timestamp is the source timestamp divided by N.
 *
 * This header is plain C with no FFmpeg dependency on purpose: it is the exact
 * mirror of speedgrid.go (the tested reference). speedgrid_c_test.go compiles
 * THIS file with the host C compiler and checks it against the Go function on
 * the same inputs, so the two cannot drift. Change both together.
 */
#ifndef SPEEDGRID_H
#define SPEEDGRID_H

#include <stdint.h>

#define SPEEDGRID_TOLERANCE_US 2000      /* absorbs 90 kHz -> us rounding of 15 fps spacing */
#define SPEEDGRID_REBASE_US 1000000      /* a backwards jump larger than this re-anchors */

typedef struct SpeedGrid {
    int speed;          /* 2, 4 or 10 */
    int fps;            /* output grid, also the nominal source cadence when pts is missing */
    int started;
    int64_t first_us;   /* source pts of the anchor frame */
    int64_t last_us;    /* relative source time of the previous frame */
    int64_t last_slot;
} SpeedGrid;

static inline void speedgrid_init(SpeedGrid *g, int speed, int fps) {
    g->speed = speed;
    g->fps = fps;
    g->started = 0;
    g->first_us = 0;
    g->last_us = 0;
    g->last_slot = -1;
}

/* Returns 1 and sets *out_us (output pts in microseconds, starting near 0)
 * when the frame is kept, 0 when it is skipped. */
static inline int speedgrid_select(SpeedGrid *g, int64_t pts_us, int has_pts, int64_t *out_us) {
    int64_t rel, slot;

    if (!g->started) {
        g->started = 1;
        g->first_us = has_pts ? pts_us : 0;
        rel = 0;
    } else if (has_pts) {
        rel = pts_us - g->first_us;
        if (rel < g->last_us - SPEEDGRID_REBASE_US) {
            g->first_us = pts_us - g->last_us;
            rel = g->last_us;
        }
    } else {
        rel = g->last_us + 1000000 / g->fps;
    }

    if (rel < g->last_us) {
        return 0;
    }
    slot = ((rel + SPEEDGRID_TOLERANCE_US) * g->fps) / ((int64_t)g->speed * 1000000);
    if (slot <= g->last_slot) {
        /* last_us is only advanced by kept frames and by forward progress */
        g->last_us = rel;
        return 0;
    }
    g->last_slot = slot;
    g->last_us = rel;
    *out_us = rel / g->speed;
    return 1;
}

#endif
