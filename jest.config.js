module.exports = {
  projects: [
    {
      displayName: 'core',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/src/core/**/__tests__/**/*.test.ts'],
      transform: { '^.+\\.[jt]sx?$': 'babel-jest' },
    },
    {
      displayName: 'app',
      preset: '@react-native/jest-preset',
      testMatch: ['<rootDir>/__tests__/**/*.test.tsx'],
    },
  ],
};
