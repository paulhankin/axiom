/* wasm-only */
/* expect-trap */
#include "host.h"

volatile int is_admin = 0;

static void clobber_stack(unsigned int n) {
    volatile char buf[n];
    for (unsigned int i = 0; i < 64 && i < n; i++) {
        buf[i] = 1;
    }
}

int main(void) {
    unsigned int dist = (unsigned int)((char *)&dist - (char *)&is_admin);
    clobber_stack(dist);
    print_i64(is_admin);
    return 0;
}
