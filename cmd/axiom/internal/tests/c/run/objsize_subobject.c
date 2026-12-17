/* flags: --c-std=gnu17 -O2 */
#include "host.h"

struct Inner {
    int x;
    char buf[4];
};

struct Outer {
    struct Inner in;
    int flag;
};

__attribute__((always_inline)) static inline size_t bos1_wrap(const void *p) {
    return __builtin_object_size(p, 1);
}

int main(void) {
    struct Outer o = { 0 };
    print_u64((unsigned long long)__builtin_object_size(o.in.buf, 1));
    print_u64((unsigned long long)bos1_wrap(o.in.buf));
    print_u64((unsigned long long)__builtin_object_size(o.in.buf, 0));
    return 0;
}
/* expect: 4 */
/* expect: 4 */
/* expect: 8 */
