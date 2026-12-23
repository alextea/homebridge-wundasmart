/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // Keep test runs light on small machines, including the one npm publish starts.
  maxWorkers: 2,
  roots: ['<rootDir>/test'],
  // Sources import each other with .js extensions, which only exist after a build.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
};
