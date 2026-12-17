/* flags: --c-std=c23 -O2 */
#include "host.h"

typedef unsigned _BitInt(8) u8_b;
typedef _BitInt(8) s8_b;
typedef unsigned _BitInt(16) u16_b;
typedef _BitInt(16) s16_b;

static u8_b shl8_v(u8_b x, unsigned int n) {
    return x << n;
}

static u8_b lshr8_v(u8_b x, unsigned int n) {
    return x >> n;
}

static s8_b ashr8_v(s8_b x, unsigned int n) {
    return x >> n;
}

static u16_b shl16_v(u16_b x, unsigned int n) {
    return x << n;
}

static s16_b ashr16_v(s16_b x, unsigned int n) {
    return x >> n;
}

int main(void) {
    volatile unsigned int n0 = 0;
    volatile unsigned int n3 = 3;
    volatile unsigned int n7 = 7;
    volatile unsigned int n12 = 12;
    volatile u8_b u8 = 0x85uwb;
    volatile s8_b s8 = -64wb;
    volatile u16_b u16 = 0x1234uwb;
    volatile s16_b s16 = -16384wb;

    print_u64((unsigned)shl8_v(u8, n0));
    print_u64((unsigned)shl8_v(u8, n3));
    print_u64((unsigned)lshr8_v(u8, n7));
    print_i64((long long)ashr8_v(s8, n3));
    print_u64((unsigned)shl16_v(u16, n12));
    print_i64((long long)ashr16_v(s16, n12));
    return 0;
}
/* expect: 133 */
/* expect: 40 */
/* expect: 1 */
/* expect: -8 */
/* expect: 16384 */
/* expect: -4 */
