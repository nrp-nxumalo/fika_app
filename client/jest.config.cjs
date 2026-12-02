module.exports = {
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/src'],
  clearMocks: true,
  moduleNameMapper: { '\\.(css)$': '<rootDir>/test/styleMock.cjs' },
};
