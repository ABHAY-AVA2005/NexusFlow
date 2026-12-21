import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertNoPublishedPorts,
  getPublishedHostPorts
} from './smoke-test-docker.mjs';

test('treats absent or null port bindings as not published', () => {
  assert.deepEqual(getPublishedHostPorts(undefined), []);
  assert.deepEqual(getPublishedHostPorts(null), []);
  assert.deepEqual(getPublishedHostPorts({}), []);
  assert.deepEqual(
    getPublishedHostPorts({
      HostConfig: { PortBindings: null },
      NetworkSettings: { Ports: { '27017/tcp': null } }
    }),
    []
  );
  assert.deepEqual(
    getPublishedHostPorts({
      HostConfig: { PortBindings: { '27017/tcp': [null] } },
      NetworkSettings: { Ports: { '27017/tcp': [null] } }
    }),
    []
  );
  assert.doesNotThrow(() =>
    assertNoPublishedPorts('mongo', {
      HostConfig: { PortBindings: {} },
      NetworkSettings: { Ports: { '27017/tcp': null } }
    })
  );
});

test('treats empty port-binding lists as not published', () => {
  const inspect = {
    HostConfig: { PortBindings: { '27017/tcp': [] } },
    NetworkSettings: { Ports: { '27017/tcp': [] } }
  };
  assert.deepEqual(getPublishedHostPorts(inspect), []);
  assert.doesNotThrow(() => assertNoPublishedPorts('mongo', inspect));
});

test('fails when HostConfig.PortBindings has an actual host port binding', () => {
  const explicitBinding = {
    HostConfig: {
      PortBindings: {
        '27017/tcp': [{ HostIp: '127.0.0.1', HostPort: '27017' }]
      }
    },
    NetworkSettings: { Ports: { '27017/tcp': null } }
  };
  assert.deepEqual(getPublishedHostPorts(explicitBinding), ['27017/tcp -> 127.0.0.1:27017']);
  assert.throws(
    () => assertNoPublishedPorts('mongo', explicitBinding),
    /Security violation: mongo must NOT be published to host/
  );

  const ephemeralBinding = {
    HostConfig: {
      PortBindings: {
        '27017/tcp': [{ HostIp: '', HostPort: '' }]
      }
    },
    NetworkSettings: { Ports: {} }
  };
  assert.deepEqual(getPublishedHostPorts(ephemeralBinding), ['27017/tcp -> <ephemeral host port>']);
  assert.throws(
    () => assertNoPublishedPorts('mongo', ephemeralBinding),
    /Security violation: mongo must NOT be published to host/
  );
});

test('fails when NetworkSettings.Ports has an active host port binding', () => {
  const inspect = {
    HostConfig: { PortBindings: {} },
    NetworkSettings: {
      Ports: {
        '27017/tcp': null,
        '5000/tcp': [{ HostIp: '0.0.0.0', HostPort: '5000' }]
      }
    }
  };
  assert.deepEqual(getPublishedHostPorts(inspect), ['5000/tcp -> 0.0.0.0:5000']);
  assert.throws(
    () => assertNoPublishedPorts('backend', inspect),
    /Security violation: backend must NOT be published to host/
  );
});
