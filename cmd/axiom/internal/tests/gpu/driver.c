// A stand-in for NVIDIA's driver library (libcuda.so.1), for sections/gpu.mjs: the
// functions that std/internal/par/cuda.ax calls, with the signatures and results of the
// CUDA driver API's reference. Memory and kernels are the PTX emulator's: a process
// (server.ax, the program that FAKE_GPU_SERVER names) keeps the one and runs the other.
//
// It is stricter than a driver: a call that a driver may take, but that the reference does
// not allow, ends the process.
// FAKE_GPU chooses faults: none (no GPU), old (one of the 6.x capability), badptx (the
// compiler refuses), crash (the driver dies in a launch), full (no memory), still
// (it dies if more than 1000 bytes are copied at a time once a kernel has run).
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef int CUresult;
enum { OK = 0, INVALID_VALUE = 1, OUT_OF_MEMORY = 2, NOT_INITIALIZED = 3, NO_DEVICE = 100, INVALID_CONTEXT = 201,
       INVALID_PTX = 218, INVALID_HANDLE = 400, NOT_FOUND = 500 };

struct module { char *text; int nargs; uint64_t trapped; };

static int to_server[2], from_server[2];
static int ready, threads_work;
static struct module *modules[256];
static int nmodules;
static int the_context;
static _Thread_local void *current;

static void wrong(const char *what) {
    fprintf(stderr, "stand-in driver: %s\n", what);
    abort();
}

static int fault(const char *name) {
    const char *f = getenv("FAKE_GPU");
    return f && strcmp(f, name) == 0;
}

static void send_all(const void *p, size_t n) {
    const char *s = p;
    while (n) {
        ssize_t r = write(to_server[1], s, n);
        if (r <= 0) wrong("the server is gone");
        s += r, n -= r;
    }
}

static void receive_all(void *p, size_t n) {
    char *s = p;
    while (n) {
        ssize_t r = read(from_server[0], s, n);
        if (r <= 0) wrong("the server is gone");
        s += r, n -= r;
    }
}

// op and three numbers; the answer's status
static void request(uint64_t op, uint64_t a, uint64_t b, uint64_t c) {
    uint64_t m[4] = { op, a, b, c };
    send_all(m, sizeof m);
}

static uint64_t answer(void) {
    uint64_t r;
    receive_all(&r, 8);
    return r;
}

static void *a_thread(void *p) {
    *(int *)p = 1;
    return p;
}

static CUresult usable(void) {
    if (!ready) return NOT_INITIALIZED;
    return current == &the_context ? OK : INVALID_CONTEXT;
}

CUresult cuInit(unsigned flags) {
    if (flags != 0) return INVALID_VALUE;
    if (fault("none")) return NO_DEVICE;
    // what a library writes must not reach the program's pipes
    printf("the driver says hello\n");
    fflush(stdout);
    pthread_t t;
    if (pthread_create(&t, 0, a_thread, &threads_work) || pthread_join(t, 0) || !threads_work) wrong("no threads");
    if (pipe(to_server) || pipe(from_server)) wrong("no pipes");
    int pid = fork();
    if (pid == 0) {
        dup2(to_server[0], 0);
        dup2(from_server[1], 1);
        close(to_server[0]), close(to_server[1]), close(from_server[0]), close(from_server[1]);
        execl(getenv("FAKE_GPU_SERVER"), "server", (char *)0);
        _exit(127);
    }
    close(to_server[0]), close(from_server[1]);
    ready = 1;
    return OK;
}

CUresult cuDeviceGet(int *device, int ordinal) {
    if (!ready) return NOT_INITIALIZED;
    if (ordinal != 0) return INVALID_VALUE;
    *device = 0;
    return OK;
}

CUresult cuDeviceGetAttribute(int *pi, int attribute, int device) {
    if (!ready) return NOT_INITIALIZED;
    if (attribute != 75 || device != 0) return INVALID_VALUE;
    *pi = fault("old") ? 6 : 8;
    return OK;
}

CUresult cuDevicePrimaryCtxRetain(void **ctx, int device) {
    if (!ready) return NOT_INITIALIZED;
    if (device != 0) return INVALID_VALUE;
    *ctx = &the_context;
    return OK;
}

CUresult cuCtxSetCurrent(void *ctx) {
    if (!ready) return NOT_INITIALIZED;
    if (ctx != &the_context) return INVALID_CONTEXT;
    current = ctx;
    return OK;
}

CUresult cuCtxSynchronize(void) { return usable(); }

CUresult cuMemAlloc_v2(uint64_t *p, size_t n) {
    CUresult r = usable();
    if (r) return r;
    if (n == 0) return INVALID_VALUE;
    if (fault("full")) return OUT_OF_MEMORY;
    request(1, n, 0, 0);
    if (answer()) return OUT_OF_MEMORY;
    *p = answer();
    return OK;
}

CUresult cuMemFree_v2(uint64_t p) {
    CUresult r = usable();
    if (r) return r;
    request(2, p, 0, 0);
    return answer() ? INVALID_VALUE : OK;
}

// A module's axiom_trap is here, as if in the GPU's memory.
static int launched;

static void copies(size_t n) {
    if (launched && n > 1000 && fault("still")) wrong("a large copy");
}

static struct module *trapped_at(uint64_t p, size_t n) {
    for (int i = 0; i < nmodules; i++)
        if (p == (uint64_t)&modules[i]->trapped) {
            if (n != 8) wrong("not all of axiom_trap");
            return modules[i];
        }
    return 0;
}

CUresult cuMemcpyHtoD_v2(uint64_t to, const void *from, size_t n) {
    CUresult r = usable();
    if (r) return r;
    struct module *m = trapped_at(to, n);
    if (m) { memcpy(&m->trapped, from, 8); return OK; }
    copies(n);
    request(3, to, n, 0);
    send_all(from, n);
    return answer() ? INVALID_VALUE : OK;
}

CUresult cuMemcpyDtoH_v2(void *to, uint64_t from, size_t n) {
    CUresult r = usable();
    if (r) return r;
    struct module *m = trapped_at(from, n);
    if (m) { memcpy(to, &m->trapped, 8); return OK; }
    copies(n);
    request(4, from, n, 0);
    if (answer()) return INVALID_VALUE;
    receive_all(to, n);
    return OK;
}

CUresult cuModuleLoadDataEx(void **module, const void *image, unsigned n, int *options, void **values) {
    CUresult r = usable();
    if (r) return r;
    if (n != 2 || options[0] != 5 || options[1] != 6) wrong("not the two options for the compiler's messages");
    const char *text = image;
    if (fault("badptx")) {
        size_t size = (size_t)values[1];
        snprintf(values[0], size, "ptxas application ptx input, line 1; error : made up");
        return INVALID_PTX;
    }
    if (!strstr(text, ".version")) return INVALID_PTX;
    const char *entry = strstr(text, "axiom_kernel");
    if (!entry || nmodules == 256) return INVALID_PTX;
    struct module *m = calloc(1, sizeof *m);
    m->text = strdup(text);
    for (const char *p = entry, *end = strchr(entry, ')'); (p = strstr(p, ".param")) && p < end; p++) m->nargs++;
    modules[nmodules++] = m;
    *module = m;
    return OK;
}

static int is_module(void *m) {
    for (int i = 0; i < nmodules; i++)
        if (modules[i] == m) return 1;
    return 0;
}

CUresult cuModuleGetFunction(void **f, void *module, const char *name) {
    CUresult r = usable();
    if (r) return r;
    if (!is_module(module)) return INVALID_HANDLE;
    if (strcmp(name, "axiom_kernel")) return NOT_FOUND;
    *f = (char *)module + 1;
    return OK;
}

CUresult cuModuleGetGlobal_v2(uint64_t *p, size_t *n, void *module, const char *name) {
    CUresult r = usable();
    if (r) return r;
    if (!is_module(module)) return INVALID_HANDLE;
    if (strcmp(name, "axiom_trap")) return NOT_FOUND;
    *p = (uint64_t)&((struct module *)module)->trapped;
    *n = 8;
    return OK;
}

CUresult cuLaunchKernel(void *f, unsigned gx, unsigned gy, unsigned gz, unsigned bx, unsigned by, unsigned bz,
                        unsigned shared, void *stream, void **params, void **extra) {
    CUresult r = usable();
    if (r) return r;
    struct module *m = (void *)((char *)f - 1);
    if (!is_module(m)) return INVALID_HANDLE;
    if (!gx || gy != 1 || gz != 1 || bx != 256 || by != 1 || bz != 1 || shared || stream || extra) wrong("a launch's arguments");
    if (fault("crash")) *(volatile int *)8 = 0;
    launched = 1;
    size_t len = strlen(m->text);
    request(5, len, m->nargs, gx);
    send_all(m->text, len);
    for (int i = 0; i < m->nargs; i++) send_all(params[i], 8);
    if (answer()) return INVALID_VALUE;
    uint64_t t = answer();
    if (t < m->trapped) m->trapped = t;
    return OK;
}
