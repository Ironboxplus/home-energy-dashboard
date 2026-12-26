/*
 * nvenc_caps_probe — answers one question with real hardware, no mock:
 *
 *   does this GPU+driver report NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE?
 *
 * That capability is the gate for runtime bitrate control through stock
 * libavcodec: nvenc.c:638 sets ctx->support_dyn_bitrate from it, and
 * reconfig_encoder() (nvenc.c:2788) does nothing at all when it is false.
 * libavcodec never logs the result, so it has to be queried directly.
 *
 * nvcuda.dll and nvEncodeAPI64.dll are resolved at runtime exactly like
 * libavcodec does (nvenc.c:319 nvenc_load_libraries), so this links against
 * neither CUDA nor FFmpeg and cross-compiles with nothing but mingw-w64:
 *
 *   x86_64-w64-mingw32-gcc -O2 -Wall -Wextra -I. \
 *     nvenc_caps_probe.c -o nvenc_caps_probe.exe
 *
 * It has no simulated-device mode. Every printed value comes from the driver
 * on the machine it runs on; a failure to reach the driver is reported as a
 * failure, never as a default.
 */
#include <windows.h>
#include <stdio.h>

#include "nvEncodeAPI.h"

/* Minimal CUDA driver API surface. Declared here rather than pulling in cuda.h
 * because the probe only needs a context to open an encode session, and the
 * CUDA Toolkit is deliberately not a build dependency. */
typedef int CUresult;
typedef int CUdevice;
typedef struct CUctx_st *CUcontext;

static CUresult(*p_cuInit)(unsigned int);
static CUresult(*p_cuDeviceGetCount)(int *);
static CUresult(*p_cuDeviceGet)(CUdevice *, int);
static CUresult(*p_cuDeviceGetName)(char *, int, CUdevice);
static CUresult(*p_cuCtxCreate)(CUcontext *, unsigned int, CUdevice);
static CUresult(*p_cuCtxDestroy)(CUcontext);

static NV_ENCODE_API_FUNCTION_LIST nv;

struct cap {
    NV_ENC_CAPS id;
    const char *name;
};

/* SUPPORT_DYN_BITRATE_CHANGE is the one that decides the project. The rest are
 * printed because they are free once a session is open and they bound the
 * design (max dimensions gate 2560x1440 input, dynamic resolution decides
 * whether rung switching can avoid a reconnect). */
static const struct cap caps[] = {
    { NV_ENC_CAPS_SUPPORT_DYN_BITRATE_CHANGE, "SUPPORT_DYN_BITRATE_CHANGE  <-- the gate" },
    { NV_ENC_CAPS_SUPPORT_DYN_RES_CHANGE,     "SUPPORT_DYN_RES_CHANGE" },
    { NV_ENC_CAPS_SUPPORT_DYN_FORCE_CONSTQP,  "SUPPORT_DYN_FORCE_CONSTQP" },
    { NV_ENC_CAPS_SUPPORT_DYN_RCMODE_CHANGE,  "SUPPORT_DYN_RCMODE_CHANGE" },
    { NV_ENC_CAPS_WIDTH_MAX,                  "WIDTH_MAX" },
    { NV_ENC_CAPS_HEIGHT_MAX,                 "HEIGHT_MAX" },
    { NV_ENC_CAPS_NUM_MAX_BFRAMES,            "NUM_MAX_BFRAMES" },
};

static int load_cuda(void)
{
    HMODULE h = LoadLibraryA("nvcuda.dll");
    if (!h) {
        fprintf(stderr, "FAIL: LoadLibrary(nvcuda.dll) err=%lu\n", GetLastError());
        return -1;
    }
    /* The _v2 suffixes are the ABI the driver actually exports. */
    p_cuInit          = (void *)GetProcAddress(h, "cuInit");
    p_cuDeviceGetCount= (void *)GetProcAddress(h, "cuDeviceGetCount");
    p_cuDeviceGet     = (void *)GetProcAddress(h, "cuDeviceGet");
    p_cuDeviceGetName = (void *)GetProcAddress(h, "cuDeviceGetName");
    p_cuCtxCreate     = (void *)GetProcAddress(h, "cuCtxCreate_v2");
    p_cuCtxDestroy    = (void *)GetProcAddress(h, "cuCtxDestroy_v2");
    if (!p_cuInit || !p_cuDeviceGetCount || !p_cuDeviceGet ||
        !p_cuDeviceGetName || !p_cuCtxCreate || !p_cuCtxDestroy) {
        fprintf(stderr, "FAIL: nvcuda.dll is missing an expected export\n");
        return -1;
    }
    return 0;
}

int main(int argc, char **argv)
{
    int device_index = (argc > 1) ? atoi(argv[1]) : 0;
    CUdevice dev;
    CUcontext ctx = NULL;
    char dev_name[128] = { 0 };
    int count = 0;
    uint32_t driver_max_ver = 0;
    void *encoder = NULL;
    NVENCSTATUS st;
    HMODULE hnv;
    NVENCSTATUS(NVENCAPI * p_GetMaxSupportedVersion)(uint32_t *);
    NVENCSTATUS(NVENCAPI * p_CreateInstance)(NV_ENCODE_API_FUNCTION_LIST *);

    printf("header NVENCAPI_VERSION = %u.%u\n",
           NVENCAPI_MAJOR_VERSION, NVENCAPI_MINOR_VERSION);

    if (load_cuda() < 0)
        return 2;
    if (p_cuInit(0) != 0) {
        fprintf(stderr, "FAIL: cuInit\n");
        return 2;
    }
    if (p_cuDeviceGetCount(&count) != 0 || count <= device_index) {
        fprintf(stderr, "FAIL: no CUDA device at index %d (count=%d)\n",
                device_index, count);
        return 2;
    }
    if (p_cuDeviceGet(&dev, device_index) != 0) {
        fprintf(stderr, "FAIL: cuDeviceGet\n");
        return 2;
    }
    p_cuDeviceGetName(dev_name, (int)sizeof(dev_name), dev);
    printf("device[%d] = %s\n", device_index, dev_name);

    if (p_cuCtxCreate(&ctx, 0, dev) != 0) {
        fprintf(stderr, "FAIL: cuCtxCreate\n");
        return 2;
    }

    hnv = LoadLibraryA("nvEncodeAPI64.dll");
    if (!hnv) {
        fprintf(stderr, "FAIL: LoadLibrary(nvEncodeAPI64.dll) err=%lu\n", GetLastError());
        return 2;
    }
    p_GetMaxSupportedVersion = (void *)GetProcAddress(hnv, "NvEncodeAPIGetMaxSupportedVersion");
    p_CreateInstance         = (void *)GetProcAddress(hnv, "NvEncodeAPICreateInstance");
    if (!p_GetMaxSupportedVersion || !p_CreateInstance) {
        fprintf(stderr, "FAIL: nvEncodeAPI64.dll is missing an expected export\n");
        return 2;
    }

    /* Reported as major.minor so a header/driver mismatch is visible rather
     * than showing up later as an opaque INVALID_VERSION. */
    if (p_GetMaxSupportedVersion(&driver_max_ver) != NV_ENC_SUCCESS) {
        fprintf(stderr, "FAIL: NvEncodeAPIGetMaxSupportedVersion\n");
        return 2;
    }
    printf("driver max NVENCAPI  = %u.%u\n", driver_max_ver >> 4, driver_max_ver & 0xf);

    nv.version = NV_ENCODE_API_FUNCTION_LIST_VER;
    st = p_CreateInstance(&nv);
    if (st != NV_ENC_SUCCESS) {
        fprintf(stderr, "FAIL: NvEncodeAPICreateInstance status=%d "
                        "(header newer than driver?)\n", (int)st);
        return 2;
    }

    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS sp = { 0 };
    sp.version    = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
    sp.deviceType = NV_ENC_DEVICE_TYPE_CUDA;
    sp.device     = ctx;
    sp.apiVersion = NVENCAPI_VERSION;
    st = nv.nvEncOpenEncodeSessionEx(&sp, &encoder);
    if (st != NV_ENC_SUCCESS) {
        /* status 10 here is the classic concurrent-session-limit refusal. */
        fprintf(stderr, "FAIL: nvEncOpenEncodeSessionEx status=%d\n", (int)st);
        return 2;
    }

    struct { const char *label; GUID guid; } codecs[] = {
        { "H264", NV_ENC_CODEC_H264_GUID },
        { "HEVC", NV_ENC_CODEC_HEVC_GUID },
    };

    for (size_t c = 0; c < sizeof(codecs) / sizeof(codecs[0]); c++) {
        printf("\n[%s]\n", codecs[c].label);
        for (size_t i = 0; i < sizeof(caps) / sizeof(caps[0]); i++) {
            NV_ENC_CAPS_PARAM cp = { 0 };
            int value = -1;
            cp.version     = NV_ENC_CAPS_PARAM_VER;
            cp.capsToQuery = caps[i].id;
            st = nv.nvEncGetEncodeCaps(encoder, codecs[c].guid, &cp, &value);
            if (st != NV_ENC_SUCCESS)
                printf("  %-42s QUERY FAILED (status=%d)\n", caps[i].name, (int)st);
            else
                printf("  %-42s %d\n", caps[i].name, value);
        }
    }

    nv.nvEncDestroyEncoder(encoder);
    p_cuCtxDestroy(ctx);
    printf("\nOK\n");
    return 0;
}
