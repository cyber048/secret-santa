import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateSecretSantaAssignments } from '../lib/draw.js';

test('generateSecretSantaAssignments produces a valid derangement for sizes 2..20', () => {
  for (const size of [2, 3, 5, 10, 20]) {
    const ids = Array.from({ length: size }, (_, i) => `p-${i}`);
    for (let run = 0; run < 25; run++) {
      const map = generateSecretSantaAssignments(ids);
      assert.equal(Object.keys(map).length, size);
      const recipients = new Set();
      for (const id of ids) {
        assert.notEqual(map[id], id, `Participant ${id} drew themselves`);
        assert.ok(ids.includes(map[id]), `Unknown recipient ${map[id]}`);
        recipients.add(map[id]);
      }
      assert.equal(recipients.size, size, 'Recipients must all be unique');
    }
  }
});

test('generateSecretSantaAssignments rejects fewer than 2 or duplicate IDs', () => {
  assert.throws(() => generateSecretSantaAssignments(['only-one']));
  assert.throws(() => generateSecretSantaAssignments(['a', 'a']));
});

test('Lobby API full flow: create, join, draw, and private assignment reveal', async () => {
  process.env.NODE_ENV = 'test';
  const { app } = await import('../server.js');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const createRes = await fetch(`${baseUrl}/api/lobbies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Friends 2027',
        budget: '10000 AMD',
        expectedCount: 3,
        hostName: 'Arman',
        hostWishlist: 'Mechanical keyboard',
        hostAvatar: 'data:image/jpeg;base64,AAAA',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.code);

    const joinArtur = await fetch(`${baseUrl}/api/lobbies/${created.code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Artur',
        wishlist: 'Warm hoodie & coffee beans',
        avatar: 'data:image/jpeg;base64,BBBB',
        ready: true,
      }),
    });
    assert.equal(joinArtur.status, 201);
    const artur = await joinArtur.json();

    const joinAni = await fetch(`${baseUrl}/api/lobbies/${created.code}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Ani',
        wishlist: 'Book & scented candle',
        avatar: 'data:image/jpeg;base64,CCCC',
        ready: true,
      }),
    });
    assert.equal(joinAni.status, 201);
    const ani = await joinAni.json();

    const drawRes = await fetch(`${baseUrl}/api/lobbies/${created.code}/draw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-participant-token': created.participantToken,
        'x-host-token': created.hostToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(drawRes.status, 200);

    const tokens = [
      { name: 'Arman', token: created.participantToken },
      { name: 'Artur', token: artur.participantToken },
      { name: 'Ani', token: ani.participantToken },
    ];

    const assignedNames = new Set();
    for (const user of tokens) {
      const viewRes = await fetch(`${baseUrl}/api/lobbies/${created.code}`, {
        headers: { 'x-participant-token': user.token },
      });
      assert.equal(viewRes.status, 200);
      const view = await viewRes.json();
      assert.equal(view.status, 'drawn');
      assert.ok(view.assignment);
      assert.notEqual(view.assignment.name, user.name);
      assert.ok(view.assignment.wishlist.length > 0);
      assert.ok(view.assignment.avatar.startsWith('data:image/'));
      assignedNames.add(view.assignment.name);
    }

    assert.equal(assignedNames.size, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
