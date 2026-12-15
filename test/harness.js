// Mock Sunbird `phoenix` runtime + fake Discord quest server + fake activity
// backend + fake clock. Usage: node test/harness.js questify-completer.js
"use strict";

const vm = require("vm");
const fs = require("fs");
const assert = require("assert");
const path = require("path");

const PLUGIN = fs.readFileSync(process.argv[2], "utf8");
const T0 = Date.parse("2026-12-11T12:00:00Z");
const iso = ms => new Date(ms).toISOString();

function makeWorld({
  settings = {},
  platform = "linux",
  quests,
  blockedUntil = null,
  inject = {},
  grants = [],
  ageGated = [],
  acfCountsIt = true,
  dms = [{ id: "555", type: 1 }],
  premium = 0,
  ignoreHeartbeats = false,
  others = {},
}) {
  let now = T0;
  const timers = [];
  const log = [];
  const requests = [];
  const fetches = [];
  const notes = [];
  const storage = new Map();
  const buttons = { serverList: [], header: [], panels: [] };

  let page = null;
  let responseHook = null;
  let unload = null;
  let accountSwitch = null;
  let command = null;
  let schema = null;

  const overrides = { ...settings };
  let currentUser = "1000";
  const failOnce = { ...inject };
  let grantSeq = 0;
  const grantList = grants.map(g => ({ ...g }));

  // Each signed-in account has its own quest state; 1000 is in front at start.
  const servers = new Map(
    [["1000", quests], ...Object.entries(others)].map(([user, list]) => [
      user,
      new Map(list.map(quest => [quest.id, quest])),
    ])
  );

  const server = servers.get("1000");

  const reply = (status, body) => ({
    status,
    ok: status >= 200 && status < 300,
    text: () => JSON.stringify(body),
    json: () => body,
  });

  const taskOf = quest => Object.keys(quest.config.task_config_v2.tasks)[0];

  function handle(method, requestPath, body, user = currentUser) {
    requests.push({
      at: now,
      method,
      path: requestPath,
      body,
      user,
    });

    // Inject a one-time failure before routing the request. This supports
    // quest actions, OAuth authorization and proxy-ticket requests.
    const questAction = requestPath.match(/^\/quests\/(\w+)\/([\w-]+)$/);
    const injectedAction = questAction
      ? questAction[2]
      : method === "POST" && requestPath.startsWith("/oauth2/authorize?")
        ? "oauth2-authorize"
        : method === "POST" && /^\/applications\/\d+\/proxy-tickets$/.test(requestPath)
          ? "proxy-tickets"
          : null;

    if (injectedAction && failOnce[injectedAction]) {
      const failure = failOnce[injectedAction];
      delete failOnce[injectedAction];
      return reply(failure.status, failure.body);
    }

    const mine = servers.get(user) ?? new Map();

    if (method === "GET" && requestPath === "/quests/@me") {
      return reply(200, {
        quests: [...mine.values()].map(quest =>
          JSON.parse(JSON.stringify(quest))
        ),
        quest_enrollment_blocked_until:
          user === "1000" ? blockedUntil : null,
      });
    }

    if (method === "GET" && requestPath === "/users/@me/channels") {
      return reply(200, dms);
    }

    if (method === "GET" && requestPath === "/oauth2/tokens") {
      return reply(200, grantList.map(grant => ({ ...grant })));
    }

    if (method === "DELETE" && requestPath.startsWith("/oauth2/tokens/")) {
      const id = requestPath.split("/").pop();
      const index = grantList.findIndex(grant => grant.id === id);

      if (index < 0) return reply(404, {});

      grantList.splice(index, 1);
      return reply(204, null);
    }

    if (method === "POST" && requestPath.startsWith("/oauth2/authorize?")) {
      const app = /client_id=(\d+)/.exec(requestPath)?.[1];

      if (!app || body?.authorize !== true) return reply(400, {});

      if (!grantList.some(grant => grant.application.id === app)) {
        grantList.push({
          id: `g${++grantSeq}`,
          application: { id: app },
        });
      }

      return reply(200, {
        location: `https://discord.com/oauth2/authorized?code=CODE${app}`,
      });
    }

    const proxyTicket = /^\/applications\/(\d+)\/proxy-tickets$/.exec(
      requestPath
    );

    if (method === "POST" && proxyTicket) {
      if (ageGated.includes(proxyTicket[1])) {
        return reply(403, {
          code: 50165,
          message: "age verification required",
        });
      }

      return reply(200, { ticket: "abc=.def=" });
    }

    const match = requestPath.match(/^\/quests\/(\w+)\/([\w-]+)$/);
    if (!match) return reply(404, {});

    const [, id, action] = match;
    const quest = mine.get(id);

    if (!quest) return reply(404, {});

    const status = (quest.user_status ??= {});
    status.user_id ??= user;

    const task = taskOf(quest);
    const taskConfig = quest.config.task_config_v2.tasks[task];

    status.progress ??= {};

    switch (action) {
      case "enroll":
        status.enrolled_at = iso(now);
        return reply(200, status);

      case "video-progress": {
        if (!status.enrolled_at) {
          return reply(400, { message: "not enrolled" });
        }

        const allowed =
          (now - Date.parse(status.enrolled_at)) / 1000 + 15;

        // Simulated anti-cheat check.
        if (body.timestamp > allowed) {
          status.flagged = true;
          return reply(400, { message: "too fast" });
        }

        const value = Math.max(
          status.progress[task]?.value ?? 0,
          body.timestamp
        );

        status.progress[task] = { value };

        if (value >= taskConfig.target && !status.completed_at) {
          status.completed_at = iso(now);
        }

        return reply(200, status);
      }

      case "heartbeat": {
        if (!status.enrolled_at) {
          return reply(400, { message: "not enrolled" });
        }

        if (
          task === "PLAY_ACTIVITY" &&
          body.stream_key !== `call:${dms[0]?.id}:1`
        ) {
          return reply(400, { message: "bad stream key" });
        }

        if (
          task.startsWith("PLAY_ON_") &&
          body.application_id !== taskConfig.applications?.[0]?.id
        ) {
          return reply(400, { message: "wrong application" });
        }

        if (task === "ACHIEVEMENT_IN_ACTIVITY") {
          return reply(403, {
            message: "validated by the activity",
          });
        }

        if (status._last && !ignoreHeartbeats) {
          const value = Math.min(
            taskConfig.target,
            (status.progress[task]?.value ?? 0) +
              Math.min((now - status._last) / 1000, 30)
          );

          status.progress[task] = { value };

          if (value >= taskConfig.target && !status.completed_at) {
            status.completed_at = iso(now);
          }
        }

        status._last = now;
        return reply(200, status);
      }

      case "claim-reward":
        if (!status.completed_at) {
          return reply(400, { message: "not complete" });
        }

        status.claimed_at = iso(now);
        return reply(200, status);
    }

    return reply(404, {});
  }

  // The activity's own backend at <app>.discordsays.com.
  function activity(url, init) {
    // Sunbird's Windows transport adds headers with WinHTTP's ADD|REPLACE
    // flags. An empty value can fail when the header does not already exist.
    if (
      platform === "windows" &&
      Object.values(init.headers ?? {}).some(value => value === "")
    ) {
      throw new Error(
        "WinHttpAddRequestHeaders: The requested header could not be located (os error 12150)"
      );
    }

    fetches.push({ at: now, url, init });

    const match = /^https:\/\/(\d+)\.discordsays\.com(\/[^?#]*)$/.exec(url);

    if (!match) {
      throw new Error(`plugin fetched an unexpected URL: ${url}`);
    }

    const [, app, requestPath] = match;
    const headers = init.headers ?? {};
    const body = JSON.parse(init.body ?? "{}");

    if (requestPath === "/.proxy/acf/authorize") {
      if (
        body.code !== `CODE${app}` ||
        !headers["X-Discord-Quest-ID"]
      ) {
        return reply(401, { message: "bad code" });
      }

      if (!grantList.some(grant => grant.application.id === app)) {
        return reply(401, { message: "app not authorized" });
      }

      return reply(200, { token: `aa.bb.${app}` });
    }

    if (requestPath === "/.proxy/acf/quest/progress") {
      if (headers["X-Auth-Token"] !== `aa.bb.${app}`) {
        return reply(401, { message: "bad token" });
      }

      if (headers["X-Discord-Quest-ID"] !== body.quest_id) {
        return reply(400, { message: "quest id mismatch" });
      }

      const quest = server.get(body.quest_id);
      const task = taskOf(quest);

      if (
        acfCountsIt &&
        body.progress >= quest.config.task_config_v2.tasks[task].target
      ) {
        quest.user_status.progress ??= {};
        quest.user_status.progress[task] = { value: body.progress };
        quest.user_status.completed_at = iso(now);
      }

      return reply(200, { status: "ok" });
    }

    return reply(404, {});
  }

  const button = kind => options => {
    const item = { ...options, removed: false };
    buttons[kind].push(item);

    const remover = () => {
      item.removed = true;
    };

    remover.update = patch =>
      Object.assign(item, patch, {
        updates: (item.updates ?? 0) + 1,
      });

    return remover;
  };

  const phoenix = {
    platform,

    log: Object.fromEntries(
      ["debug", "info", "warn", "error"].map(level => [
        level,
        (...args) => log.push([level, args.join(" ")]),
      ])
    ),

    settings: {
      define(definitions) {
        schema = definitions;
        const result = {};

        for (const key of Object.keys(definitions)) {
          Object.defineProperty(result, key, {
            get: () =>
              key in overrides
                ? overrides[key]
                : definitions[key].default,
            set: value => {
              overrides[key] = value;
            },
            enumerable: true,
          });
        }

        return result;
      },
    },

    storage: {
      get: key =>
        storage.has(key) ? JSON.parse(storage.get(key)) : undefined,
      set: (key, value) => storage.set(key, JSON.stringify(value)),
      delete: key => storage.delete(key),
      keys: () => [...storage.keys()],
    },

    ui: {
      toast: toast => notes.push({ at: now, toast }),

      notify: options => {
        notes.push({ at: now, ...options });
        return () => {};
      },

      addServerListButton: button("serverList"),
      addHeaderButton: button("header"),

      addUserPanel: panel => {
        const handleState = {
          history: [panel],
          current: panel,
          removed: false,
        };

        buttons.panels.push(handleState);

        const handle = () => {
          handleState.removed = true;
          handleState.current = null;
        };

        handle.update = nextPanel => {
          handleState.current = nextPanel;
          handleState.history.push(nextPanel);
        };

        return handle;
      },

      openPage: options => {
        page = { ...options, open: true };
        const currentPage = page;

        return {
          close: () => {
            currentPage.open = false;
          },
        };
      },

      showSheet: async () => -1,
    },

    commands: {
      register: definition => {
        command = definition;
        return () => {};
      },
      list: () => [],
    },

    sleep: milliseconds =>
      new Promise(resolve => {
        timers.push({ at: now + milliseconds, resolve });
      }),

    onUnload: callback => {
      unload = callback;
    },

    onAccountSwitch: callback => {
      accountSwitch = callback;
    },

    fetch: async (url, init) => activity(url, init),

    discord: {
      me: async () => ({
        id: currentUser,
        premium_type: premium,
      }),

      get: async requestPath =>
        handle("GET", requestPath),

      delete: async requestPath =>
        handle("DELETE", requestPath),

      post: async (requestPath, body) =>
        handle("POST", requestPath, body),

      onResponse: (filter, callback) => {
        responseHook = { filter, callback };
        return () => {};
      },
    },
  };

  const context = vm.createContext({
    phoenix,
    console,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
  });

  vm.runInContext(PLUGIN, context, {
    filename: "questify-completer.js",
  });

  const flush = async () => {
    for (let index = 0; index < 20; index++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  };

  return {
    phoenix,
    server,
    requests,
    fetches,
    log,
    notes,
    storage,
    overrides,
    buttons,
    grantList,

    get now() {
      return now;
    },

    get page() {
      return page;
    },

    async advanceUntil(predicate, maxMs) {
      const end = now + maxMs;
      await flush();

      while (!predicate() && now < end) {
        timers.sort((a, b) => a.at - b.at);
        const timer = timers.shift();

        if (!timer) break;

        now = Math.max(now, timer.at);
        timer.resolve();
        await flush();
      }

      await flush();
    },

    async advance(milliseconds) {
      await this.advanceUntil(() => false, milliseconds);
    },

    /** Simulate Discord loading a quest list for the front or a background account. */
    async clientFetchesQuests(user = currentUser) {
      const response = handle(
        "GET",
        "/quests/@me",
        undefined,
        user
      );

      if (!responseHook) {
        throw new Error("Quest-list response hook was not registered");
      }

      await responseHook.callback({
        method: "GET",
        path: "/quests/@me",
        status: response.status,
        body: response.text(),
        json: response.json,
      });

      await flush();
    },

    async cmd(subcommand, options = {}) {
      let output = null;

      await command.execute(subcommand, {
        subcommand: [subcommand],
        options,
        channelId: "1",
        currentUserId: currentUser,
        reply: message => {
          output = message;
          return "x";
        },
      });

      await flush();
      return output;
    },

    /** Press a button on the open board, optionally under a quest card. */
    async pressPage(label, questName) {
      assert.ok(page?.open, "board is open");

      const sections = page.sections;
      let targetButton;

      if (questName) {
        const index = sections.findIndex(
          section =>
            section.type === "text" &&
            section.title?.includes(questName)
        );

        assert.ok(index >= 0, `card for ${questName} on the board`);

        const buttonSection = sections
          .slice(index + 1)
          .find(section => section.type === "buttons");

        targetButton = buttonSection?.buttons.find(
          item => item.label === label
        );

        assert.ok(
          targetButton,
          `button ${label} for ${questName}; have ${JSON.stringify(
            buttonSection?.buttons.map(item => item.label)
          )}`
        );
      } else {
        targetButton = sections
          .filter(section => section.type === "buttons")
          .flatMap(section => section.buttons)
          .find(item => item.label === label);

        assert.ok(
          targetButton,
          `button ${label}; have ${JSON.stringify(
            sections
              .filter(section => section.type === "buttons")
              .flatMap(section => section.buttons.map(item => item.label))
          )}`
        );
      }

      targetButton.onPress();
      await flush();
    },

    /** The board as plain text, top to bottom. */
    boardText() {
      return (page?.sections ?? [])
        .map(section =>
          section.type === "buttons"
            ? `[${section.buttons.map(item => item.label).join("] [")}]`
            : `${section.title ?? ""}\n${section.text ?? ""}`
        )
        .join("\n");
    },

    setting(key, value) {
      overrides[key] = value;
      schema[key].onChange?.(value);
    },

    pressSetting(key) {
      schema[key].onPress();
    },

    async switchAccount(id) {
      currentUser = id;
      accountSwitch(id);
      await flush();
    },

    /** Another account comes to the front before Sunbird tells plugins. */
    frontChangesTo(id) {
      currentUser = id;
    },

    servers,

    async unload() {
      unload();
      await flush();
    },
  };
}

function quest(
  id,
  {
    task = "WATCH_VIDEO",
    target = 60,
    enrolledAgo = null,
    expiresIn = 86400e3,
    completed = false,
    claimed = false,
    reward = 4,
    name,
    app,
    orbs = 700,
    user = "1000",
  } = {}
) {
  const userStatus =
    enrolledAgo == null
      ? null
      : {
          user_id: user,
          quest_id: id,
          enrolled_at: iso(T0 - enrolledAgo * 1000),
          progress: {},
        };

  if (completed) {
    userStatus.completed_at = iso(T0 - 1000);
    userStatus.progress[task] = { value: target };
  }

  if (claimed) {
    assert.ok(userStatus, "claimed quest fixture must also be enrolled");
    userStatus.claimed_at = iso(T0 - 500);
  }

  const taskConfig = {
    type: task,
    target,
    ...(app ? { applications: [{ id: app }] } : {}),
  };

  return {
    id,

    config: {
      expires_at: iso(T0 + expiresIn),

      application: {
        id: "legacy" + id,
        name: "App " + id,
      },

      messages: {
        quest_name: name ?? `Quest ${id}`,
      },

      rewards_config: {
        platforms: [0],
        rewards: [
          reward === 4
            ? {
                type: 4,
                orb_quantity: orbs,
                premium_orb_quantity: Math.round(orbs * 1.2),
                messages: { name: `${orbs} Orbs` },
              }
            : {
                type: reward,
                messages: { name: `Reward ${id}` },
              },
        ],
      },

      task_config_v2: {
        tasks: {
          [task]: taskConfig,
        },
      },
    },

    user_status: userStatus,
  };
}

let failures = 0;

async function test(name, callback) {
  try {
    await callback();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures++;
    console.log(
      `FAIL  ${name}\n      ${error.stack
        .split("\n")
        .slice(0, 8)
        .join("\n      ")}`
    );
  }
}

const posts = (world, regex) =>
  world.requests.filter(
    request => request.method === "POST" && regex.test(request.path)
  );

const st = (world, id) =>
  world.server.get(id).user_status ?? {};

const ON = { unlocked: true };

// Sunbird's own header reader: `// @key value` lines up to the first line
// of code, with @permissions split on whitespace and @platform on commas.
function sunbirdHeader(source) {
  const result = {};

  for (const raw of source.split("\n")) {
    const line = raw.trim();

    if (!line) continue;
    if (!line.startsWith("//")) break;

    const tag = line.slice(2).trim();
    if (!tag.startsWith("@")) continue;

    const body = tag.slice(1);
    const index = body.indexOf(" ");

    result[index < 0 ? body : body.slice(0, index)] =
      index < 0 ? "" : body.slice(index + 1).trim();
  }

  return result;
}

const SUNBIRD_PERMISSIONS = [
  "gateway",
  "rewrite",
  "gateway-send",
  "discord",
  "discord-read",
  "discord-write",
  "http",
  "messages",
  "hooks",
  "native",
];

(async () => {
  await test("header parses the way Sunbird reads it", async () => {
    const header = sunbirdHeader(PLUGIN);
    const permissions = (header.permissions ?? "")
      .split(/\s+/)
      .filter(Boolean);

    for (const permission of permissions) {
      assert.ok(
        SUNBIRD_PERMISSIONS.includes(permission),
        `@permissions: ${permission} is not one Sunbird knows`
      );
    }

    for (const needed of ["discord", "http"]) {
      assert.ok(
        permissions.includes(needed),
        `uses phoenix.${needed === "http" ? "fetch" : needed} but doesn't declare ${needed}`
      );
    }

    assert.ok(
      /^\d+\.\d+\.\d+$/.test(header.version ?? ""),
      `@version ${header.version}`
    );

    assert.ok(
      PLUGIN.includes(`const VERSION = "${header.version}";`),
      "VERSION constant matches @version"
    );

    const packageJson = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "..", "package.json"),
        "utf8"
      )
    );

    assert.strictEqual(
      packageJson.version,
      header.version,
      "package.json version matches @version"
    );

    assert.ok(
      header.description && header.author,
      "description and author present"
    );

    assert.strictEqual(
      header.enabled,
      "false",
      "ships turned off"
    );
  });

  await test("locked by default: watches, sends nothing", async () => {
    const world = makeWorld({
      quests: [quest("1", { enrolledAgo: 0 })],
    });

    await world.clientFetchesQuests();
    await world.advance(10 * 60e3);

    assert.strictEqual(posts(world, /./).length, 0);
  });

  await test("locked tracking remains read-only and loads quests", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 60,
          name: "Tracked while locked",
        }),
      ],
      settings: { scanEvery: 0 },
    });

    await world.clientFetchesQuests();

    const status = await world.cmd("status");

    assert.ok(
      /Tracked while locked/.test(status),
      "quest is visible while automation is locked"
    );

    assert.ok(
      world.requests.some(
        request =>
          request.method === "GET" &&
          request.path === "/quests/@me"
      ),
      "quest list was fetched"
    );

    assert.strictEqual(
      world.requests.filter(request => request.method !== "GET").length,
      0,
      "no POST or DELETE requests while locked"
    );

    assert.strictEqual(
      world.fetches.length,
      0,
      "no activity-server requests while locked"
    );
  });

  await test(
    "Discord quest-list response immediately detects a newly accepted quest with periodic refresh disabled",
    async () => {
      const world = makeWorld({
        quests: [],
        settings: { ...ON, scanEvery: 0 },
      });

      world.server.set(
        "new-quest",
        quest("new-quest", {
          enrolledAgo: 0,
          target: 15,
          name: "Newly accepted quest",
        })
      );

      const before = world.requests.filter(
        request =>
          request.method === "GET" &&
          request.path === "/quests/@me"
      ).length;

      await world.clientFetchesQuests();

      const after = world.requests.filter(
        request =>
          request.method === "GET" &&
          request.path === "/quests/@me"
      ).length;

      assert.ok(
        after >= before + 2,
        "Discord's request and the plugin's response-hook refresh both occurred"
      );

      const status = await world.cmd("status");

      assert.ok(
        /Newly accepted quest/.test(status),
        "the newly accepted quest was detected"
      );
    }
  );

  await test("full run: queue order, pacing, games, claim, filters", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 60,
          expiresIn: 2 * 86400e3,
          name: "Video late",
        }),
        quest("2", {
          target: 30,
          expiresIn: 86400e3,
          name: "Video soon",
        }),
        quest("3", {
          task: "PLAY_ON_DESKTOP",
          target: 120,
          enrolledAgo: 0,
          expiresIn: 3 * 86400e3,
          name: "Game",
          app: "90003",
        }),
        quest("4", {
          task: "STREAM_ON_DESKTOP",
          target: 60,
          enrolledAgo: 0,
          name: "Stream",
        }),
        quest("5", {
          completed: true,
          enrolledAgo: 300,
          name: "Done unclaimed",
        }),
        quest("6", {
          enrolledAgo: 0,
          expiresIn: -1000,
          name: "Expired",
        }),
        quest("7", {
          enrolledAgo: 0,
          reward: 2,
          name: "In-game reward",
        }),
      ],

      settings: {
        ...ON,
        autoEnroll: true,
        types: ["video", "play"],
        claim: true,
        rewards: ["4"],
      },

      inject: {
        "video-progress": {
          status: 429,
          body: { retry_after: 3 },
        },
      },
    });

    await world.clientFetchesQuests();
    await world.advance(20e3);

    const middleStatus = await world.cmd("status");

    await world.advanceUntil(
      () => ["1", "2", "3"].every(id => st(world, id).claimed_at),
      3 * 3600e3
    );

    console.log(
      "\n--- /quests status after 20s ---\n" +
        middleStatus +
        "\n"
    );

    for (const id of ["1", "2", "3", "5"]) {
      assert.ok(st(world, id).claimed_at, `quest ${id} claimed`);
    }

    assert.strictEqual(
      posts(world, /\/quests\/(4|6|7)\//).length,
      0,
      "stream/expired/filtered untouched"
    );

    assert.ok(
      /use a real Go Live session with a viewer/.test(middleStatus),
      "stream quest explains itself"
    );

    assert.ok(
      !["1", "2", "3"].some(id => st(world, id).flagged),
      "never tripped the too-fast check"
    );

    const work = posts(world, /video-progress|heartbeat/).map(
      request => request.path.split("/")[2]
    );

    assert.deepStrictEqual(
      work.filter((id, index) => id !== work[index - 1]),
      ["2", "1", "3"],
      "soonest expiry first, no interleaving"
    );

    assert.ok(
      world.log.some(([, message]) => /rate-limited/.test(message)),
      "429 retried"
    );

    assert.ok(
      posts(world, /\/quests\/3\/heartbeat/).every(
        request => request.body.application_id === "90003"
      ),
      "task-level app id, not the legacy one"
    );

    assert.ok(
      posts(world, /\/quests\/3\/heartbeat/).some(
        request => request.body.terminal === true
      ),
      "terminal heartbeat"
    );
  });

  await test("catch-up pacing finishes old acceptances fast, still under the cap", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 3600,
          target: 900,
        }),
      ],
      settings: {
        ...ON,
        videoPace: "catchup",
      },
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    assert.ok(
      st(world, "1").completed_at && !st(world, "1").flagged
    );

    assert.ok(
      world.now - T0 < 120e3,
      `took ${(world.now - T0) / 1000}s`
    );
  });

  await test("real-time pacing on a fresh 300s video takes about 300s", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 300,
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    const took = (world.now - T0) / 1000;

    assert.ok(
      !st(world, "1").flagged && took >= 280 && took <= 420,
      `took ${took}s`
    );
  });

  await test("video-progress retries a 503 and completes the quest", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 15,
        }),
      ],
      settings: ON,
      inject: {
        "video-progress": {
          status: 503,
          body: { message: "temporary server error" },
        },
      },
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      600e3
    );

    assert.ok(
      st(world, "1").completed_at,
      "quest completed after the temporary server error"
    );

    assert.ok(
      posts(world, /video-progress/).length >= 2,
      "video-progress request was retried"
    );
  });

  await test("heartbeat retries a 502 and continues the activity quest", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "PLAY_ACTIVITY",
          target: 60,
          enrolledAgo: 0,
          app: "70002",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
      inject: {
        heartbeat: {
          status: 502,
          body: { message: "temporary server error" },
        },
      },
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      600e3
    );

    assert.ok(
      st(world, "1").completed_at,
      "activity quest completed"
    );

    assert.ok(
      posts(world, /heartbeat/).length >= 2,
      "heartbeat request was retried"
    );
  });

  await test("enrollment POST is not automatically replayed after a 503", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          target: 30,
          name: "Enrollment failure",
        }),
      ],
      settings: {
        ...ON,
        autoEnroll: true,
        scanEvery: 0,
      },
      inject: {
        enroll: {
          status: 503,
          body: { message: "temporary server error" },
        },
      },
    });

    await world.clientFetchesQuests();
    await world.advance(20e3);

    assert.strictEqual(
      posts(world, /\/quests\/1\/enroll/).length,
      1,
      "enrollment was not replayed"
    );
  });

  await test("claim-reward POST is not automatically replayed after a 503", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          completed: true,
          enrolledAgo: 100,
          name: "Claim once",
        }),
      ],
      settings: ON,
      inject: {
        "claim-reward": {
          status: 503,
          body: { message: "temporary server error" },
        },
      },
    });

    await world.clientFetchesQuests();
    world.pressSetting("board");
    await world.pressPage("Claim", "Claim once");
    await world.advance(5e3);

    assert.strictEqual(
      posts(world, /\/quests\/1\/claim-reward/).length,
      1,
      "claim request was not replayed"
    );

    assert.ok(
      !st(world, "1").claimed_at,
      "failed claim was not marked as successful"
    );
  });

  await test("OAuth authorization POST is not replayed after a 503", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
      inject: {
        "oauth2-authorize": {
          status: 503,
          body: { message: "temporary server error" },
        },
      },
    });

    await world.clientFetchesQuests();
    await world.advance(20e3);
    await world.clientFetchesQuests();
    await world.advance(5e3);

    assert.strictEqual(
      world.requests.filter(
        request =>
          request.method === "POST" &&
          request.path.startsWith("/oauth2/authorize?")
      ).length,
      1,
      "OAuth authorization was not replayed"
    );
  });

  await test("proxy-ticket POST is not replayed after a 503", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
      inject: {
        "proxy-tickets": {
          status: 503,
          body: { message: "temporary server error" },
        },
      },
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      600e3
    );

    assert.ok(
      st(world, "1").completed_at,
      "activity quest completed without a proxy ticket"
    );

    assert.strictEqual(
      posts(world, /\/applications\/70001\/proxy-tickets/).length,
      1,
      "proxy-ticket request was not replayed"
    );

    const authorizeFetch = world.fetches.find(
      fetch => /\/\.proxy\/acf\/authorize$/.test(fetch.url)
    );

    assert.ok(authorizeFetch, "activity authorization request was sent");

    assert.ok(
      !authorizeFetch.init.headers.Referer,
      "the failed proxy-ticket request did not produce a Referer"
    );
  });

  await test("activity achievement: OAuth → discordsays → grant removed", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
      grants: [
        {
          id: "keep",
          application: { id: "123456" },
        },
      ],
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      600e3
    );

    await world.advance(10e3);

    assert.ok(st(world, "1").completed_at, "completed");

    assert.deepStrictEqual(
      world.grantList.map(grant => grant.id),
      ["keep"],
      "only our temporary grant removed"
    );

    assert.ok(
      world.fetches.every(fetch =>
        /^https:\/\/70001\.discordsays\.com\/\.proxy\/acf\//.test(fetch.url)
      )
    );

    const progress = world.fetches.find(
      fetch => /progress/.test(fetch.url)
    );

    assert.ok(
      /discord_proxy_ticket=/.test(progress.init.headers.Referer),
      "proxy ticket in referer"
    );

    assert.ok(
      world.notes.some(note => note.title === "Quest completed")
    );
  });

  await test("activity achievement: an authorization you already had is left alone", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
      grants: [
        {
          id: "yours",
          application: { id: "70001" },
        },
      ],
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      600e3
    );

    await world.advance(10e3);

    assert.ok(st(world, "1").completed_at);

    assert.deepStrictEqual(
      world.grantList.map(grant => grant.id),
      ["yours"]
    );

    assert.strictEqual(
      world.requests.filter(request => request.method === "DELETE").length,
      0
    );
  });

  await test("activity achievement: age-gated activity fails clearly and cleans up", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
      ageGated: ["70001"],
    });

    await world.clientFetchesQuests();
    await world.advance(60e3);

    assert.ok(!st(world, "1").completed_at);
    assert.strictEqual(
      world.grantList.length,
      0,
      "temporary grant removed after failure"
    );
    assert.strictEqual(
      world.fetches.length,
      0,
      "never contacted the activity"
    );

    assert.ok(/age-gated/.test(await world.cmd("status")));
  });

  await test("activity achievement: refuses a non-numeric app id (no fetch)", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "evil.example.com/x",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
    });

    await world.clientFetchesQuests();
    await world.advance(30e3);

    assert.strictEqual(world.fetches.length, 0);
    assert.strictEqual(posts(world, /oauth2/).length, 0);
  });

  await test("activities are off by default: no OAuth, a clear reason", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(60e3);

    assert.strictEqual(
      world.requests.filter(request => /oauth2/.test(request.path)).length,
      0
    );

    assert.ok(
      /enable Activities in Quest types/.test(await world.cmd("status"))
    );
  });

  await test("PLAY_ACTIVITY heartbeats anchor to a real DM", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "PLAY_ACTIVITY",
          target: 90,
          enrolledAgo: 0,
          app: "70002",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    assert.ok(st(world, "1").completed_at);

    assert.ok(
      posts(world, /heartbeat/).every(
        request => request.body.stream_key === "call:555:1"
      )
    );
  });

  await test(
    "Discord not crediting an activity achievement causes a permanent failure, not a loop",
    async () => {
      const world = makeWorld({
        quests: [
          quest("1", {
            task: "ACHIEVEMENT_IN_ACTIVITY",
            target: 1,
            enrolledAgo: 0,
            app: "70001",
          }),
        ],
        settings: {
          ...ON,
          types: ["activity"],
        },
        acfCountsIt: false,
      });

      await world.clientFetchesQuests();
      await world.advance(30e3);
      await world.advance(90e3);
      await world.clientFetchesQuests();

      const count = world.fetches.length;

      await world.clientFetchesQuests();
      await world.advance(120e3);

      assert.strictEqual(
        world.fetches.length,
        count,
        "activity achievement is not automatically re-run"
      );

      assert.ok(
        /didn't count it/.test(await world.cmd("status"))
      );
    }
  );

  await test("board: Orb Value sorts by highest Orb reward, then earliest expiry", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          orbs: 200,
          expiresIn: 86400e3,
          name: "Two hundred Orbs",
        }),
        quest("2", {
          enrolledAgo: 0,
          orbs: 900,
          expiresIn: 2 * 86400e3,
          name: "Nine hundred Orbs",
        }),
        quest("3", {
          enrolledAgo: 0,
          orbs: 900,
          expiresIn: 86400e3,
          name: "Nine hundred sooner",
        }),
        quest("4", {
          enrolledAgo: 0,
          reward: 2,
          expiresIn: 3 * 86400e3,
          name: "No Orbs",
        }),
      ],
      settings: {
        ...ON,
        autoComplete: false,
        questSort: "orbs",
        scanEvery: 0,
      },
    });

    await world.clientFetchesQuests();
    world.pressSetting("board");

    const board = world.boardText();

    const positions = [
      board.indexOf("Nine hundred sooner"),
      board.indexOf("Nine hundred Orbs"),
      board.indexOf("Two hundred Orbs"),
      board.indexOf("No Orbs"),
    ];

    assert.ok(
      positions.every(position => position >= 0),
      board
    );

    assert.ok(
      positions[0] < positions[1] &&
        positions[1] < positions[2] &&
        positions[2] < positions[3],
      `incorrect Orb Value ordering:\n${board}`
    );
  });

  await test("board: claimed quests are hidden by default and shown when enabled", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 100,
          claimed: true,
          completed: true,
          name: "Already claimed quest",
        }),
      ],
      settings: {
        ...ON,
        scanEvery: 0,
      },
    });

    await world.clientFetchesQuests();
    world.pressSetting("board");

    assert.ok(
      !/Already claimed quest/.test(world.boardText()),
      "claimed quests are hidden by default"
    );

    world.setting("showClaimed", true);

    assert.ok(
      /Already claimed quest/.test(world.boardText()),
      "claimed quest appears when the setting is enabled"
    );
  });

  await test("board: Ready to claim → Queue → Needs you, with Orbs and ETA in the header", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "STREAM_ON_DESKTOP",
          target: 60,
          enrolledAgo: 0,
          name: "Stream it",
        }),
        quest("2", {
          enrolledAgo: 0,
          target: 120,
          orbs: 500,
          name: "Video A",
        }),
        quest("3", {
          completed: true,
          enrolledAgo: 100,
          orbs: 300,
          name: "Finished one",
        }),
        quest("4", {
          enrolledAgo: 0,
          target: 60,
          orbs: 200,
          name: "Video B",
          expiresIn: 2 * 86400e3,
        }),
        quest("5", {
          enrolledAgo: 0,
          expiresIn: -1000,
          name: "Old expired",
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(5e3);
    world.pressSetting("board");

    const board = world.boardText();

    const claimAt = board.indexOf("READY TO CLAIM");
    const queueAt = board.indexOf("QUEUE");
    const needsAt = board.indexOf("NEEDS YOU");

    assert.ok(
      claimAt >= 0 && claimAt < queueAt && queueAt < needsAt,
      `column order:\n${board}`
    );

    assert.ok(
      /🔮 1,000 Orbs in tracked quests/.test(board),
      `header orbs (300 + 500 + 200):\n${board}`
    );

    assert.ok(
      /1 ready to claim/.test(board) &&
        /2 queued or active/.test(board) &&
        /1 need attention/.test(board),
      board
    );

    assert.ok(
      /Estimated remaining queue time: \d/.test(board),
      "total ETA"
    );

    assert.ok(/Up next/.test(board), "queue position shown");

    assert.ok(
      /Stream it\s+—\s+stream quest: use a real Go Live session with a viewer/.test(board),
      "needs-you reason"
    );

    assert.ok(!/Old expired/.test(board), "expired quests hidden");
    assert.ok(/▰/.test(board), "progress bar on the running card");

    console.log("\n--- the board ---\n" + board + "\n");
  });

  await test("board: Nitro accounts see the boosted Orb payout", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 60,
          orbs: 700,
        }),
      ],
      settings: ON,
      premium: 2,
    });

    await world.clientFetchesQuests();
    await world.advance(1e3);
    world.pressSetting("board");

    assert.ok(
      /🔮 840 Orbs in tracked quests/.test(world.boardText()),
      world.boardText()
    );
  });

  await test("board: manual mode, Start, Stop, and the header button tooltip", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 120,
          name: "Manual video",
        }),
      ],
      settings: {
        ...ON,
        autoComplete: false,
      },
    });

    await world.clientFetchesQuests();
    await world.advance(30e3);

    assert.strictEqual(
      posts(world, /./).length,
      0,
      "manual mode waits"
    );

    world.pressSetting("board");

    assert.ok(
      /ready to start/i.test(world.boardText()) &&
        /Manual mode/.test(world.boardText())
    );

    await world.pressPage("Start", "Manual video");
    await world.advance(40e3);

    const headerButton = world.buttons.header[0];

    assert.ok(
      /^Quests · \d+%$/.test(headerButton.label),
      `tooltip while running: ${headerButton.label}`
    );

    assert.strictEqual(
      headerButton.tint,
      0xff23a55a,
      "green while running"
    );

    assert.ok(world.page.open, "board redrawn and still open");

    await world.pressPage("Stop", "Manual video");

    const count = posts(world, /./).length;

    await world.advance(60e3);

    assert.strictEqual(
      posts(world, /./).length,
      count,
      "Stop from the board works"
    );

    await world.pressPage("Start", "Manual video");

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    await world.advance(5e3);

    assert.strictEqual(
      headerButton.label,
      "Quests · 1 to claim"
    );

    assert.strictEqual(
      headerButton.tint,
      0xfff0b232,
      "gold when there's something to claim"
    );

    assert.strictEqual(
      world.buttons.serverList.length,
      0,
      "no server-list pill any more"
    );
  });

  await test("board: Claim closes the board, claims, and reopens it", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          completed: true,
          enrolledAgo: 100,
          orbs: 700,
          name: "Claim me",
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    world.pressSetting("board");

    await world.pressPage("Claim", "Claim me");
    await world.advance(5e3);

    assert.ok(st(world, "1").claimed_at, "claimed");

    assert.ok(
      world.notes.some(note => note.toast === "Claimed 700 Orbs")
    );

    assert.ok(world.page.open, "board back after a successful claim");
    assert.ok(!/READY TO CLAIM/.test(world.boardText()), "claimed quest left the board");

    assert.ok(
      /700 Orbs claimed/.test(world.boardText())
    );
  });

  await test("board: a captcha leaves the board closed and says where to claim", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          completed: true,
          enrolledAgo: 100,
          name: "Captcha one",
        }),
      ],
      settings: ON,
      inject: {
        "claim-reward": {
          status: 400,
          body: {
            captcha_key: ["captcha-required"],
            captcha_sitekey: "site",
            captcha_service: "hcaptcha",
          },
        },
      },
    });

    await world.clientFetchesQuests();
    world.pressSetting("board");

    await world.pressPage("Claim", "Captcha one");
    await world.advance(5e3);

    assert.ok(!st(world, "1").claimed_at);

    assert.ok(
      !world.page.open,
      "board stays closed so nothing covers Discord's captcha"
    );

    assert.ok(
      world.notes.some(note =>
        /Claim on Discord's Quests page/.test(note.title ?? "")
      ),
      JSON.stringify(world.notes)
    );

    assert.strictEqual(
      posts(world, /claim-reward/).length,
      1,
      "no retry loop against a captcha"
    );

    world.pressSetting("board");

    assert.ok(
      /Discord requested a captcha/.test(world.boardText()),
      "reason stays on the card"
    );

    await world.clientFetchesQuests();
    world.pressSetting("board");

    assert.ok(
      /Discord requested a captcha/.test(world.boardText()),
      "reason survives a refresh"
    );

    await world.pressPage("Try claim again", "Captcha one");
    await world.advance(5e3);

    assert.ok(
      st(world, "1").claimed_at,
      "a later try can go through"
    );
  });

  await test("board: Claim all claims every finished quest", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          completed: true,
          enrolledAgo: 100,
          orbs: 100,
        }),
        quest("2", {
          completed: true,
          enrolledAgo: 100,
          orbs: 250,
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    world.pressSetting("board");

    await world.pressPage("Claim all (2)");
    await world.advance(10e3);

    assert.ok(
      st(world, "1").claimed_at && st(world, "2").claimed_at
    );

    assert.ok(
      world.notes.some(note => note.toast === "Claimed 350 Orbs")
    );
  });

  await test("board: Skip moves a quest to Needs you, Unskip brings it back", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 600,
          name: "Skip me",
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(10e3);
    world.pressSetting("board");

    await world.pressPage("Skip", "Skip me");

    const count = posts(world, /video-progress/).length;

    await world.advance(60e3);

    assert.strictEqual(
      posts(world, /video-progress/).length,
      count
    );

    assert.ok(
      /NEEDS YOU[\s\S]*Skip me\s+—\s+skipped by you/.test(world.boardText()),
      world.boardText()
    );

    await world.pressPage("Unskip Skip me");

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    assert.ok(st(world, "1").completed_at);
  });

  await test("now-playing panel: shows the running quest with progress, then goes away", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 120,
          orbs: 700,
          name: "Playing now",
        }),
        quest("2", {
          enrolledAgo: 0,
          target: 60,
          expiresIn: 9 * 86400e3,
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(45e3);

    const panel = world.buttons.panels[0];

    assert.ok(panel && panel.current, "panel shown while running");
    assert.strictEqual(panel.current.title, "Playing now");

    assert.ok(
      /700 Orbs/.test(panel.current.subtitle) &&
        /\+1 queued/.test(panel.current.subtitle),
      panel.current.subtitle
    );

    assert.ok(
      panel.current.progress.value > 0 &&
        panel.current.progress.value < 1
    );

    assert.ok(
      /^\d+:\d\d$/.test(panel.current.progress.start) &&
        /^-\d+:\d\d$/.test(panel.current.progress.end),
      JSON.stringify(panel.current.progress)
    );

    await world.advanceUntil(
      () =>
        st(world, "1").completed_at &&
        st(world, "2").completed_at,
      3600e3
    );

    await world.advance(5e3);

    assert.strictEqual(
      panel.current,
      null,
      "hidden once nothing runs"
    );
  });

  await test("now-playing panel and header button can both be turned off", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 120,
        }),
      ],
      settings: {
        ...ON,
        nowPlaying: false,
        headerButton: false,
      },
    });

    await world.clientFetchesQuests();
    await world.advance(30e3);

    assert.ok(
      world.buttons.panels.every(panel => !panel.current),
      "no panel"
    );

    assert.strictEqual(
      world.buttons.header.filter(button => !button.removed).length,
      0,
      "no header button"
    );

    world.setting("headerButton", true);

    assert.strictEqual(
      world.buttons.header.filter(button => !button.removed).length,
      1,
      "button comes back when turned on"
    );
  });

  await test("Windows: activity achievements send no empty headers (os error 12150)", async () => {
    const world = makeWorld({
      platform: "windows",
      quests: [
        quest("1", {
          task: "ACHIEVEMENT_IN_ACTIVITY",
          target: 1,
          enrolledAgo: 0,
          app: "70001",
        }),
      ],
      settings: {
        ...ON,
        types: ["activity"],
      },
    });

    await world.clientFetchesQuests();

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      600e3
    );

    assert.ok(
      st(world, "1").completed_at,
      "completed on Windows: " + (await world.cmd("status"))
    );

    assert.ok(
      world.fetches.every(fetch =>
        Object.values(fetch.init.headers).every(value => value !== "")
      ),
      "no empty header values"
    );

    assert.ok(
      !("X-Auth-Token" in world.fetches[0].init.headers),
      "no auth token header before there's a token"
    );

    assert.ok(
      world.fetches[1].init.headers["X-Auth-Token"],
      "token sent once we have one"
    );
  });

  await test("uncounted game heartbeats stop after ~3 minutes with a clear reason", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "PLAY_ON_DESKTOP",
          target: 900,
          enrolledAgo: 0,
          app: "90001",
          name: "Uncounted game",
        }),
      ],
      settings: {
        ...ON,
        types: ["play"],
      },
      ignoreHeartbeats: true,
    });

    await world.clientFetchesQuests();
    await world.advance(60 * 60e3);

    const heartbeats = posts(world, /heartbeat/);

    assert.ok(
      heartbeats.length >= 8 && heartbeats.length <= 14,
      `stopped after ~3 min, sent ${heartbeats.length}`
    );

    assert.strictEqual(
      heartbeats[heartbeats.length - 1].body.terminal,
      true,
      "session closed with a terminal heartbeat"
    );

    const count = heartbeats.length;

    await world.clientFetchesQuests();
    await world.advance(2 * 3600e3);

    assert.strictEqual(
      posts(world, /heartbeat/).length,
      count,
      "not retried on later refreshes"
    );

    const status = await world.cmd("status");

    assert.ok(
      /Need attention:\s*1/.test(status) &&
        /only count on Discord for Windows/.test(status),
      status
    );

    assert.ok(
      world.notes.some(note => note.title === "Quest failed")
    );
  });

  await test("uncounted heartbeats on Windows get the Windows wording", async () => {
    const world = makeWorld({
      platform: "windows",
      quests: [
        quest("1", {
          task: "PLAY_ON_DESKTOP",
          target: 900,
          enrolledAgo: 0,
          app: "90001",
        }),
      ],
      settings: {
        ...ON,
        types: ["play"],
      },
      ignoreHeartbeats: true,
    });

    await world.clientFetchesQuests();
    await world.advance(30 * 60e3);

    const status = await world.cmd("status");

    assert.ok(
      /game actually running/.test(status) &&
        !/only count on Discord for Windows/.test(status),
      status
    );
  });

  await test("a 401 halts all automation until you press Refresh", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "PLAY_ON_DESKTOP",
          target: 120,
          enrolledAgo: 0,
          app: "90001",
          name: "Game",
          expiresIn: 3600e3,
        }),
        quest("2", {
          enrolledAgo: 0,
          target: 60,
          name: "Video after",
          expiresIn: 2 * 86400e3,
        }),
      ],
      settings: {
        ...ON,
        types: ["video", "play"],
        scanEvery: 5,
      },
      inject: {
        heartbeat: {
          status: 401,
          body: { message: "401: Unauthorized" },
        },
      },
    });

    await world.clientFetchesQuests();
    await world.advance(5e3);

    const count = world.requests.length;

    await world.advance(60 * 60e3);

    assert.strictEqual(
      world.requests.length,
      count,
      `nothing at all sent after the 401 (got ${world.requests
        .slice(count)
        .map(request => request.method + " " + request.path)
        .join(", ")})`
    );

    assert.ok(
      world.notes.some(note => note.title === "Quest automation stopped")
    );

    world.pressSetting("board");

    assert.ok(
      /⛔ Stopped after Discord answered 401/.test(world.boardText()),
      world.boardText()
    );

    await world.pressPage("Refresh");

    await world.advanceUntil(
      () => st(world, "2").completed_at,
      3600e3
    );

    assert.ok(
      st(world, "2").completed_at,
      "Refresh resumes the queue"
    );
  });

  await test("mobile: header button with running tint, mobile task and location", async () => {
    const mobileQuest = quest("1", {
      target: 30,
    });

    mobileQuest.config.task_config_v2.tasks.WATCH_VIDEO_ON_MOBILE = {
      type: "WATCH_VIDEO_ON_MOBILE",
      target: 30,
    };

    const world = makeWorld({
      platform: "android",
      quests: [mobileQuest],
      settings: {
        ...ON,
        autoEnroll: true,
      },
    });

    assert.strictEqual(world.buttons.serverList.length, 0);
    assert.strictEqual(world.buttons.header.length, 1);

    await world.clientFetchesQuests();
    await world.advance(5e3);

    assert.strictEqual(
      posts(world, /enroll/)[0].body.location,
      12
    );

    assert.strictEqual(
      world.buttons.header[0].tint,
      0xff23a55a
    );
  });

  await test("/quests stop halts within a few seconds", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 600,
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(60e3);
    await world.cmd("stop");

    const count = posts(world, /./).length;

    await world.advance(5 * 60e3);

    assert.strictEqual(posts(world, /./).length, count);
  });

  await test("account switch: nothing more goes out for the old account", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 600,
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(30e3);
    const before = world.requests.length;
    await world.switchAccount("2000");


    await world.advance(120e3);

    const after = world.requests.slice(before);

    assert.strictEqual(
      after.filter(request => request.method === "POST").length,
      0,
      JSON.stringify(after.map(request => request.path))
    );

    assert.ok(
      after.some(request => request.method === "GET"),
      "rescanned as the new account"
    );
  });

  await test("account switch: the other account's quests never land on the board", async () => {
    // Desktop keeps every signed-in account connected, and onResponse
    // sees all of their requests.
    const world = makeWorld({
      quests: [
        quest("1", {
          completed: true,
          enrolledAgo: 100,
          name: "Done by A",
        }),
      ],
      others: {
        "2000": [
          quest("1", {
            name: "Done by A",
          }),
        ],
      },
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(5e3);
    await world.switchAccount("2000");
    await world.advance(5e3);

    await world.clientFetchesQuests("1000");
    await world.advance(5e3);

    world.pressSetting("board");

    assert.ok(
      !/READY TO CLAIM/.test(world.boardText()),
      world.boardText()
    );

    assert.ok(
      /not accepted/i.test(world.boardText()),
      "B sees B's own state"
    );

    assert.strictEqual(
      world.requests.filter(
        request => request.user === "2000" && request.method === "POST"
      ).length,
      0
    );
  });

  await test("account switch: a reply for another account stops the quest before the switch is told", async () => {
    // Sunbird waits about one second for a new front account to settle;
    // requests in that gap may be sent as that account.
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 600,
        }),
      ],
      others: {
        "2000": [
          quest("1", {
            enrolledAgo: 0,
            target: 600,
            user: "2000",
          }),
        ],
      },
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(30e3);
    world.frontChangesTo("2000");
    await world.advance(120e3);

    const asOtherAccount = world.requests.filter(
      request => request.user === "2000" && request.method === "POST"
    );

    assert.ok(
      asOtherAccount.length <= 1,
      `stopped after the first reply for B, sent ${asOtherAccount.length}`
    );
  });

  await test("a quest list that can't be traced to an account is re-fetched, not trusted", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          completed: true,
          enrolledAgo: 100,
          name: "Mine to claim",
        }),
      ],
      others: {
        "3000": [
          quest("1", {
            name: "Mine to claim",
          }),
        ],
      },
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(60e3);

    const getCount = () =>
      world.requests.filter(
        request =>
          request.user === "1000" &&
          request.method === "GET" &&
          request.path === "/quests/@me"
      ).length;

    const before = getCount();

    await world.clientFetchesQuests("3000");
    await world.advance(5e3);

    assert.ok(
      getCount() > before,
      "fetched its own list as the account in front"
    );

    world.pressSetting("board");

    assert.ok(
      /READY TO CLAIM/.test(world.boardText()),
      world.boardText()
    );
  });

  await test("unload stops everything and removes buttons", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 600,
        }),
      ],
      settings: {
        ...ON,
        scanEvery: 1,
      },
    });

    await world.clientFetchesQuests();
    await world.advance(30e3);
    await world.unload();

    const count = world.requests.length;

    await world.advance(30 * 60e3);

    assert.strictEqual(world.requests.length, count);

    assert.ok(
      world.buttons.header.every(button => button.removed),
      "header button removed"
    );
  });

  await test("background check picks up quests without opening the page", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 30,
        }),
      ],
      settings: {
        ...ON,
        scanEvery: 5,
      },
    });

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    assert.ok(st(world, "1").completed_at);
  });

  await test("accept lockout from Discord is respected and remembered", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          target: 30,
        }),
      ],
      settings: {
        ...ON,
        autoEnroll: true,
      },
      blockedUntil: iso(T0 + 45 * 60e3),
    });

    await world.clientFetchesQuests();
    await world.advance(60e3);

    assert.strictEqual(
      posts(world, /enroll/).length,
      0
    );

    assert.ok(/Enrollment lockout:/.test(await world.cmd("status")));

    assert.ok(
      [...world.storage.keys()].some(key =>
        key.startsWith("blockedUntil")
      )
    );
  });

  await test("/quests skip, unskip and start by name", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 600,
          name: "Fortnite Video",
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(20e3);

    assert.ok(
      /Skipping/.test(
        await world.cmd("skip", { quest: "fortnite" })
      )
    );

    const count = posts(world, /./).length;

    await world.clientFetchesQuests();
    await world.advance(120e3);

    assert.strictEqual(
      posts(world, /./).length,
      count
    );

    assert.ok(
      /may be queued again/.test(
        await world.cmd("unskip", { quest: "1" })
      )
    );

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    assert.ok(st(world, "1").completed_at);
  });

  await test("a hard failure is reported, not hammered", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          enrolledAgo: 0,
          target: 60,
        }),
      ],
      settings: ON,
      inject: {
        "video-progress": {
          status: 403,
          body: { message: "nope" },
        },
      },
    });

    await world.clientFetchesQuests();
    await world.advance(10e3);
    await world.clientFetchesQuests();
    await world.advance(10e3);

    assert.strictEqual(posts(world, /./).length, 1);

    assert.ok(
      world.notes.some(note => note.title === "Quest failed")
    );
  });

  await test("turning a type on picks up quests already seen", async () => {
    const world = makeWorld({
      quests: [
        quest("1", {
          task: "PLAY_ON_DESKTOP",
          target: 60,
          enrolledAgo: 0,
          app: "90001",
        }),
      ],
      settings: ON,
    });

    await world.clientFetchesQuests();
    await world.advance(10e3);

    assert.strictEqual(posts(world, /./).length, 0);

    world.setting("types", ["video", "play"]);

    await world.advanceUntil(
      () => st(world, "1").completed_at,
      3600e3
    );

    assert.ok(st(world, "1").completed_at);
  });

  console.log(
    failures ? `\n${failures} FAILED` : "\nall passed"
  );

  process.exit(failures ? 1 : 0);
})();
