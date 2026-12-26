module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/test/**/*.test.ts'],
  setupFiles: ['<rootDir>/jest.setup.js'],
  transform: {
    '^.+\\.tsx?$': ['@swc/jest'],
  },
  // 覆蓋率（npm test -- --coverage，PR checks）：列出所有原始碼 → 沒有任何測試載入的新檔案也算 0%。
  // Coverage lists every source file, so a new file that no test loads counts as 0%.
  collectCoverageFrom: [
    '*/src/**/*.ts',
    // 這兩支本身就是測試，在 Dev 對真實環境執行 / These two are tests themselves, run against real AWS in Dev.
    '!ordering/src/custom-resources/smoke-test.ts',
    '!ordering/src/order-tests/**',
  ],
  // 防止退步，不是品質分數（2026-12-23：行 94.7%、分支 83.6%）/ A regression guard, not a quality score.
  coverageThreshold: { global: { lines: 90, branches: 80 } },
};
