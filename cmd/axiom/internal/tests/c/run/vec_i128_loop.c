/* flags: --c-std=gnu23 -O2 */
#include "host.h"

__attribute__((noinline))
static int sum_with_u128(const int *a, unsigned long n, unsigned __int128 *out_big) {
    unsigned long i = 0;
    unsigned __int128 big = 0;
    int s = 0;
    while (i < n) {
        s += a[i];
        i += 1;
        big += 1;
    }
    *out_big = big;
    return s;
}

int main(void) {
    int a[64];
    for (int i = 0; i < 64; i++) {
        a[i] = 3;
    }
    unsigned __int128 big = 0;
    int s = sum_with_u128(a, 64, &big);
    print_i64(s);
    print_u64((unsigned long long)big);
    return 0;
}
/* expect: 192 */
/* expect: 64 */
