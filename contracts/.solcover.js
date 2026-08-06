module.exports = {
  // Only instrument the production contract — exclude test-only mocks.
  skipFiles: ['mocks/MockUSDC.sol', 'mocks/MaliciousToken.sol'],
};
