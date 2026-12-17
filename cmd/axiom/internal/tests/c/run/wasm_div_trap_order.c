/* flags: --c-std=gnu17 */
/* expect-trap */
#include "host.h"

__attribute__((noinline))
static int test_order(int a, int b) {
    int d = a / b;
    print_i64(999);
    return d;
}

int main(void) {
    volatile int zero = 0;
    return test_order(10, zero);
}
