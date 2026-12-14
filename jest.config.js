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
    {
      // Platform modules import react-native (NativeModules/NativeEventEmitter),
      // so they need the RN preset rather than the node environment.
      displayName: 'platform',
      preset: '@react-native/jest-preset',
      testMatch: ['<rootDir>/src/platform/**/__tests__/**/*.test.ts'],
    },
  ],
};
