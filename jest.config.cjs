const path = require('path');

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/packages', '<rootDir>/plugins', '<rootDir>/web'],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  moduleNameMapper: {
    '^@quantbosphorus/quant-core$': path.resolve(__dirname, 'packages/quant-core/src/index.ts'),
    '^@grafana/data$': '<rootDir>/scripts/jest.grafanaDataMock.cjs',
    '^@grafana/ui$': '<rootDir>/scripts/jest.grafanaUiMock.cjs',
    '\\.(css|less|scss)$': '<rootDir>/scripts/jest.styleMock.cjs',
    '\\.(svg|png|jpg)$': '<rootDir>/scripts/jest.fileMock.cjs',
  },
  setupFilesAfterEnv: ['<rootDir>/scripts/jest.setup.cjs'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: path.resolve(__dirname, 'tsconfig.base.json'),
      },
    ],
  },
};
