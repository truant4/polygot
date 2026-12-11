/** Starter snippets per source language, loaded by the "Load sample" button. */
export const SAMPLES: Record<string, string> = {
  c: `#include <stdio.h>

int main() {
    int total = 0;
    for (int i = 1; i <= 5; i++) {
        total = total + i;
        if (i % 2 == 0) {
            printf("%d is even\\n", i);
        } else {
            printf("%d is odd\\n", i);
        }
    }
    printf("sum = %d\\n", total);
    return 0;
}
`,
};

export const sampleFor = (lang: string): string => SAMPLES[lang] ?? "";
