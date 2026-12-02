import { defineConfig } from 'vitest/config';

/**
 * Windows 上多个测试文件并行时，vitest 的 SSR 模块缓存会撞车（同一次运行里几个 worker
 * 抢着写 %TEMP% 下同一个 hash，报 EPERM）。文件串行跑能绕开，代价只有几秒。
 */
export default defineConfig({
  // 缓存也留在插件目录里，别往主程序目录或别处写。
  cacheDir: '.cache',
  test: {
    include: ['tests/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
