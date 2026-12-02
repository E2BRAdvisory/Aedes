import { describe, expect, it } from 'vitest';

import { isPrivateHost } from './privateHost';

describe('isPrivateHost', () => {
  it.each([
    'https://localhost/v1',
    'https://localhost./v1',
    'https://x.localhost./v1',
    'https://api.localhost:8443/v1',
    'https://127.0.0.1/v1',
    'https://10.0.0.5/v1',
    'https://172.16.0.1/v1',
    'https://172.31.255.255/v1',
    'https://192.168.1.1/v1',
    'https://169.254.169.254/latest',
    'https://100.64.0.1/v1',
    'https://0.0.0.0/v1',
    'https://[::1]/v1',
    'https://[::]/v1',
    'https://[fd12:3456::1]/v1',
    'https://[fe80::1]/v1',
    'https://[::ffff:10.0.0.1]/v1',
  ])('%s is private', (url) => {
    expect(isPrivateHost(url)).toBe(true);
  });

  it.each(['https://api.openai.com/v1', 'https://8.8.8.8/v1', 'https://172.32.0.1/v1', 'https://100.128.0.1/v1', 'https://[2001:4860::1]/v1', 'https://localhost.example.com/v1', 'not a url', ''])(
    '%s is not',
    (url) => {
      expect(isPrivateHost(url)).toBe(false);
    },
  );
});
