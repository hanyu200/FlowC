export interface Example { id: string; title: string; desc: string; tag: string; code: string; stdin?: string; }

export const EXAMPLES: Example[] = [
  {
    id: 'bubble', title: '冒泡排序', tag: '数组 · 嵌套 for', desc: '数组初始化、嵌套 for、if、交换与遍历输出',
    code: `#include <stdio.h>
int main(void) {
    int a[8] = {5, 2, 9, 1, 5, 6, 3, 8};
    int n = 8;
    int i, j, t;
    for (i = 0; i < n - 1; i++) {
        for (j = 0; j < n - 1 - i; j++) {
            if (a[j] > a[j + 1]) {
                t = a[j];
                a[j] = a[j + 1];
                a[j + 1] = t;
            }
        }
    }
    for (i = 0; i < n; i++) printf("%d ", a[i]);
    printf("\\n");
    return 0;
}
`,
  },
  {
    id: 'list', title: '单链表', tag: 'struct · malloc/free', desc: 'struct Node 自引用、malloc 建表、指针遍历、释放内存',
    code: `#include <stdio.h>
#include <stdlib.h>
struct Node { int val; struct Node *next; };
int main(void) {
    struct Node *head = NULL;
    int i;
    for (i = 1; i <= 5; i++) {
        struct Node *p = (struct Node *)malloc(sizeof(struct Node));
        p->val = i * 10;
        p->next = head;
        head = p;
    }
    struct Node *q = head;
    int sum = 0;
    while (q != NULL) {
        printf("%d ", q->val);
        sum += q->val;
        q = q->next;
    }
    printf("sum=%d\\n", sum);
    while (head != NULL) {
        struct Node *nxt = head->next;
        free(head);
        head = nxt;
    }
    return 0;
}
`,
  },
  {
    id: 'hanoi', title: '汉诺塔', tag: '递归 · 调用栈', desc: '递归、多帧调用栈、全局变量 moves 实时变化',
    code: `#include <stdio.h>
int moves = 0;
void hanoi(int n, char from, char to, char via) {
    if (n == 0) return;
    hanoi(n - 1, from, via, to);
    moves++;
    printf("%d: %c -> %c\\n", n, from, to);
    hanoi(n - 1, via, to, from);
}
int main(void) {
    hanoi(3, 'A', 'C', 'B');
    printf("moves=%d\\n", moves);
    return 0;
}
`,
  },
  {
    id: 'strings', title: '字符串统计', tag: 'char[] · string.h', desc: '字符数组、指针遍历、ctype 判断、strlen/strcpy/strcat',
    code: `#include <stdio.h>
#include <string.h>
#include <ctype.h>
int main(void) {
    char s[] = "Hello FlowC 2026";
    int letters = 0, digits = 0, spaces = 0;
    int i;
    for (i = 0; s[i] != '\\0'; i++) {
        if (isalpha(s[i])) letters++;
        else if (isdigit(s[i])) digits++;
        else if (isspace(s[i])) spaces++;
    }
    printf("len=%lu letters=%d digits=%d spaces=%d\\n", strlen(s), letters, digits, spaces);
    char t[40];
    strcpy(t, s);
    strcat(t, "!");
    printf("%s cmp=%d\\n", t, strcmp(s, t) < 0);
    return 0;
}
`,
  },
  {
    id: 'sieve', title: '素数筛', tag: '数组 · 嵌套循环', desc: '埃氏筛、复合赋值、条件嵌套，演示大数组只返回前 64 项',
    code: `#include <stdio.h>
int main(void) {
    int n = 50;
    int isp[51];
    int i, j, cnt = 0;
    for (i = 0; i <= n; i++) isp[i] = 1;
    isp[0] = 0; isp[1] = 0;
    for (i = 2; i * i <= n; i++) {
        if (isp[i]) {
            for (j = i * i; j <= n; j += i) isp[j] = 0;
        }
    }
    for (i = 2; i <= n; i++) if (isp[i]) { printf("%d ", i); cnt++; }
    printf("\\ncount=%d\\n", cnt);
    return 0;
}
`,
  },
  {
    id: 'fib', title: '递归斐波那契', tag: '递归 · 单步入/过/出', desc: '递归调用、表达式内嵌函数调用，适合演示步入 / 步过 / 步出',
    code: `#include <stdio.h>
int fib(int n) {
    if (n <= 1) return n;
    return fib(n - 1) + fib(n - 2);
}
int main(void) {
    int i;
    for (i = 0; i < 8; i++) printf("%d ", fib(i));
    printf("\\n");
    return 0;
}
`,
  },
  {
    id: 'breakif', title: '循环与提前退出', tag: 'for · while · continue', desc: 'while / for / do-while 与循环体内 if / break 的示例。',
    code: `#include <stdio.h>
int main(void) {
    int i, sum = 0;
    for (i = 0; i < 100; i++) {
        if (i >= 10) break;
        if (i % 2 == 1) continue;
        sum += i;
    }
    printf("sum=%d i=%d\\n", sum, i);
    int n = 0;
    while (n < 20) {
        if (n * n > 30) break;
        n++;
    }
    printf("n=%d\\n", n);
    return 0;
}
`,
  },
  {
    id: 'struct', title: 'struct Point', tag: 'struct · 指针 · 初始化', desc: 'struct 定义、{1,2} 初始化、-> 成员修改、& 取地址',
    code: `#include <stdio.h>
struct Point { int x; int y; };
int main(void) {
    struct Point p = { 1, 2 };
    struct Point *q = &p;
    q->x = q->x + 10;
    printf("(%d, %d)\\n", p.x, p.y);
    return 0;
}
`,
  },
  {
    id: 'mylib', title: '预处理区 · 自定义库 mylib', tag: 'include · 宏 · 自定义库', desc: '勾选 mylib 后调用 sq / max，调用节点使用统一的橙色子程序形。',
    code: `#include <stdio.h>
#include "mylib.h"
#define SCALE 2
int main(void) {
    int a = 7;
    int r = sq(a) + max(a, SCALE * 2);
    int t = 0;
    sq(5);
    max(3, 4);
    printf("r=%d sq=%d max=%d\\n", r, sq(5), max(10, 3));
    return 0;
}
`,
  },
  {
    id: 'hello', title: '入门 · 第一个程序', tag: 'stdio.h', desc: '预处理勾选 include → 变量赋值 → printf 输出（样例 A）',
    code: `#include <stdio.h>
int main(void) {
    int a = 3;
    a = a + 1;
    printf("a=%d\\n", a);
    return 0;
}
`,
  },
  {
    id: 'stdin', title: '标准输入 · scanf / stdin', tag: 'scanf · stdin 文本区', desc: '从 stdout 上方的 stdin 文本区读取两个整数和名字；scanf 返回匹配项数，可用 %d/%s/%c 等',
    code: `#include <stdio.h>
int main(void) {
    int a = 0, b = 0;
    printf("input two integers: ");
    scanf("%d %d", &a, &b);
    printf("sum=%d\\n", a + b);
    char name[32];
    scanf("%31s", name);
    printf("hello, %s\\n", name);
    return 0;
}
`,
    stdin: `3 5
FlowC
`,
  },
];

export const DEFAULT_CODE = EXAMPLES.find(e => e.id === 'breakif')!.code;
export const NEW_C_TEMPLATE = `#include <stdio.h>

int main(void) {
    return 0;
}
`;
