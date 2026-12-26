module.exports = {
  testEnvironment: 'node',
  // lib 也要列入：只有 test 時，沒被測試載入的檔案不會出現在覆蓋率裡 / Without lib, files no test loads are invisible to coverage.
  roots: ['<rootDir>/test', '<rootDir>/lib'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['@swc/jest']
  },
  setupFilesAfterEnv: ['aws-cdk-lib/testhelpers/jest-autoclean'],
  // 覆蓋率（npm test -- --coverage，PR checks）：列出所有檔案 → 沒有測試的新 stack 也算 0%。
  // Coverage lists every file, so a new stack without a test counts as 0%.
  // bin/app.ts（組裝 stack）不計入：PR checks 的 cdk synth dev／prod 會實際執行它 / bin/app.ts is exercised by cdk synth instead.
  collectCoverageFrom: ['lib/**/*.ts'],
  // 防止退步，不是品質分數（2026-12-23：行 99.0%、分支 85.9%）/ A regression guard, not a quality score.
  coverageThreshold: { global: { lines: 95, branches: 80 } },
};
