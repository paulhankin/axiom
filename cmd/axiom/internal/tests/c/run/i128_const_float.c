/* flags: --c-std=gnu23 */
#include "host.h"

int main(void) {
    __int128 mn = -((__int128)1 << 126) * 2;
    double d_const = (double)(-((__int128)1 << 126) * 2);
    float f_const = (float)(-((__int128)1 << 126) * 2);
    volatile __int128 vmn = mn;
    double d_rt = (double)vmn;
    float f_rt = (float)vmn;

    unsigned long long db_const = 0;
    unsigned long long db_rt = 0;
    unsigned int fb_const = 0;
    unsigned int fb_rt = 0;
    __builtin_memcpy(&db_const, &d_const, sizeof(db_const));
    __builtin_memcpy(&db_rt, &d_rt, sizeof(db_rt));
    __builtin_memcpy(&fb_const, &f_const, sizeof(fb_const));
    __builtin_memcpy(&fb_rt, &f_rt, sizeof(fb_rt));

    print_i64(db_const == db_rt);
    print_i64(fb_const == fb_rt);
    print_u64(db_const);
    print_u64(fb_const);
    return 0;
}
/* expect: 1 */
/* expect: 1 */
/* expect: 14402511608330846208 */
/* expect: 4278190080 */
