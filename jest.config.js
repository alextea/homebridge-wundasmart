/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  // Sources import each other with .js extensions, which only exist after a build.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
};
