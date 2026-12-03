import { Sensor } from './Sensor';
import React, {
  useCallback, useEffect, useMemo, useRef, useState,
} from 'react';

import {
  AppState, FlatList, Modal, Platform, Pressable,
  ScrollView, StatusBar, StyleSheet, Text, View,
  useWindowDimensions,
} from 'react-native';

import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';

import Svg, {
  Circle, Defs, Ellipse, G,
  LinearGradient, Path, Rect, Stop,
} from 'react-native-svg';

import AsyncStorage from '@react-native-async-storage/async-storage';

const H = 600;
const REST = 0.16;
const RUN_PREFIX = 'refloat.run.v1:';

const clamp = (value, min, max) =>
  Math.max(min, Math.min(max, value));

function clock(seconds) {
  const total = Math.max(0, Math.floor(seconds));

  return (
    String(Math.floor(total / 60)).padStart(2, '0') +
    ':' +
    String(total % 60).padStart(2, '0')
  );
}
 
 
function formatDate(timestamp) {
  return new Date(timestamp).toLocaleString('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

// 3초: 속도 증가
// 6초: 통로 축소
// 9초: 속도 증가
// 12초: 통로 축소
// 이후에도 계속 반복합니다.
function getDifficulty(time) {
  const phase = Math.floor(
    Math.max(0, time) / 3
  );

  const speedSteps = Math.ceil(phase / 2);
  const gapSteps = Math.floor(phase / 2);

  return {
    speed: 150 + speedSteps * 15,
    gap: 100 + 150 * Math.pow(0.8, gapSteps),
  };
}

// ────────── 기록 저장 ──────────

function validRun(record) {
  return (
    record &&
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    Number.isInteger(record.score) &&
    record.score >= 0 &&
    Number.isFinite(record.seconds) &&
    record.seconds >= 0 &&
    Number.isFinite(record.endedAt) &&
    record.endedAt >= 0 &&
    (
      record.reason === 'collision' ||
      record.reason === 'quit'
    )
  );
}

function rankRuns(records) {
  return [...records].sort((a, b) =>
    b.score - a.score ||
    b.seconds - a.seconds ||
    a.endedAt - b.endedAt ||
    a.id.localeCompare(b.id)
  );
}

function closeRun(session, game, reason) {
  if (!session || session.finished) return null;

  session.finished = true;

  return {
    id: session.id,
    score: game.score,
    seconds: Math.floor(game.time),
    endedAt: Date.now(),
    reason,
  };
}

function createRunStore(storage) {
  const items = new Map();
  const pending = new Map();
  const inFlight = new Map();
  const listeners = new Set();

  let loading = false;
  let readError = false;
  let saveError = false;
  let loadPromise = null;

  const snapshot = () => ({
    records: [...items.values()],
    pending: pending.size,
    loading,
    readError,
    saveError,
  });

  const emit = () => {
    listeners.forEach(listener => listener(snapshot()));
  };

  const persist = record => {
    if (inFlight.has(record.id)) {
      return inFlight.get(record.id);
    }

    const task = Promise.resolve()
      .then(() =>
        storage.setItem(
          RUN_PREFIX + record.id,
          JSON.stringify(record)
        )
      )
      .then(() => {
        pending.delete(record.id);
        if (!pending.size) saveError = false;
      })
      .catch(() => {
        saveError = true;
      })
      .finally(() => {
        inFlight.delete(record.id);
        emit();
      });

    inFlight.set(record.id, task);
    return task;
  };

  const load = () => {
    if (loadPromise) return loadPromise;

    loading = true;
    readError = false;
    emit();

    loadPromise = Promise.resolve()
      .then(async () => {
        const keys = (await storage.getAllKeys())
          .filter(key => key.startsWith(RUN_PREFIX));

        let invalid = false;

        for (let i = 0; i < keys.length; i += 100) {
          const pairs = await storage.multiGet(
            keys.slice(i, i + 100)
          );

          for (const [key, value] of pairs) {
            if (value === null) continue;

            try {
              const record = JSON.parse(value);

              if (
                !validRun(record) ||
                key !== RUN_PREFIX + record.id
              ) {
                invalid = true;
              } else if (!items.has(record.id)) {
                items.set(record.id, record);
              }
            } catch {
              invalid = true;
            }
          }
        }

        readError = invalid;
      })
      .catch(() => {
        readError = true;
      })
      .finally(() => {
        loading = false;
        loadPromise = null;
        emit();
      });

    return loadPromise;
  };

  return {
    snapshot,
    load,

    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());

      return () => listeners.delete(listener);
    },

    add(record) {
      if (!validRun(record)) {
        throw new Error('Invalid run');
      }

      if (items.has(record.id)) {
        return Promise.resolve();
      }

      const copy = { ...record };

      items.set(copy.id, copy);
      pending.set(copy.id, copy);
      emit();

      return persist(copy);
    },

    retry() {
      return Promise.all([
        readError ? load() : Promise.resolve(),
        ...[...pending.values()].map(persist),
      ]);
    },
  };
}

function useRunHistory() {
  const [store] = useState(
    () => createRunStore(AsyncStorage)
  );

  const [history, setHistory] = useState(
    () => store.snapshot()
  );

  useEffect(() => {
    const unsubscribe = store.subscribe(setHistory);
    store.load();

    return unsubscribe;
  }, [store]);

  return {
    ...history,
    add: store.add,
    retry: store.retry,
  };
}

// ────────── 게임 엔진 ──────────

function newGame(width) {
  const game = {
    width,
    x: Math.min(230, width * 0.24),
    y: 300,
    vy: 0,
    time: 0,
    distance: 0,
    score: 0,
    status: 'ready',
    gates: [],
    stars: [],
    id: 0,
    seed: 42,
  };

  fill(game);
  return game;
}

function fill(game) {
  let last = game.gates[game.gates.length - 1];
  const { gap } = getDifficulty(game.time);

  while (!last || last.x < game.width + 400) {
    game.seed = (
      Math.imul(game.seed, 1664525) + 1013904223
    ) >>> 0;

    const gate = {
      id: ++game.id,

      x: last
        ? last.x + 390
        : Math.max(game.width + 100, game.x + 600),

      y: last
        ? clamp(
            last.y +
              (game.seed / 4294967296 - 0.5) * 160,
            230,
            370
          )
        : 300,

      gap,
      width: 90,
    };

    game.gates.push(gate);

    game.stars.push(
      {
        id: ++game.id,
        x: gate.x - 135,
        y: last ? (last.y + gate.y) / 2 : 300,
      },
      {
        id: ++game.id,
        x: gate.x + 45,
        y: gate.y,
      }
    );

    last = gate;
  }
}

function hitRect(x, y, radius, left, top, width, height) {
  return (
    (x - clamp(x, left, left + width)) ** 2 +
    (y - clamp(y, top, top + height)) ** 2
  ) <= radius * radius;
}

function step(game, seconds, effort) {
  if (!Number.isFinite(seconds) || seconds <= 0) return;

  effort = Number.isFinite(effort)
    ? clamp(effort, 0, 1)
    : 0.5;

  let remaining = seconds;

  while (
    remaining > 0.000001 &&
    game.status === 'playing'
  ) {
    const dt = Math.min(remaining, 1 / 120);
    remaining -= dt;

    const target = effort >= 0.5
      ? (0.5 - effort) * 330
      : (0.5 - effort) * 190;

    game.vy += (
      target - game.vy
    ) * (1 - Math.exp(-6 * dt));

    game.y += game.vy * dt;
    game.time += dt;

    const { speed, gap } = getDifficulty(game.time);
    const dx = speed * dt;

    game.distance += dx;

    game.gates.forEach(gate => {
      gate.x -= dx;
      gate.gap = gap;
    });

    game.stars.forEach(star => {
      star.x -= dx;

      if (
        !star.taken &&
        Math.hypot(
          game.x - star.x,
          game.y - star.y
        ) < 37
      ) {
        star.taken = true;
        game.score++;
      }
    });

    if (game.y < 24 || game.y > H - 24) {
      game.status = 'over';
    }

    for (const gate of game.gates) {
      const top = gate.y - gate.gap / 2;
      const bottom = gate.y + gate.gap / 2;

      if (
        hitRect(
          game.x, game.y, 24,
          gate.x, 0, gate.width, top
        ) ||
        hitRect(
          game.x, game.y, 24,
          gate.x, bottom, gate.width, H - bottom
        )
      ) {
        game.status = 'over';
      }
    }

    game.gates = game.gates.filter(
      gate => gate.x + gate.width > -100
    );

    game.stars = game.stars.filter(
      star => star.x > -100
    );

    fill(game);
  }
}

// ────────── 게임 그래픽 ──────────

function Rock({ x, y, height, flip = false }) {
  return (
    <G
      transform={
        `translate(${x},${y})` +
        (flip ? ' scale(1,-1)' : '')
      }
    >
      <Path
        d={`M3 ${height + 8}V28Q3 2 28 2H62Q87 2 87 28V${height + 8}Z`}
        fill="#ECAA87"
      />

      <Path
        d={`M9 ${height + 8}V30Q9 9 29 8H61Q80 8 81 30V${height + 8}Z`}
        fill="#55978C"
      />

      {Array.from(
        { length: Math.ceil(height / 75) },
        (_, i) => (
          <G key={i}>
            <Path
              d={`M12 ${i * 75 + 15} 50 ${i * 75 + 7} 67 ${i * 75 + 38} 42 ${i * 75 + 76} 10 ${i * 75 + 62}Z`}
              fill={i % 2 ? '#76AC98' : '#8ABBA5'}
            />

            <Path
              d={`M50 ${i * 75 + 7} 79 ${i * 75 + 23} 82 ${i * 75 + 64} 42 ${i * 75 + 76} 67 ${i * 75 + 38}Z`}
              fill="#3D827D"
            />

            <Ellipse
              cx="15" cy={i * 75 + 40}
              rx="8" ry="4" fill="#B8CE76"
            />

            <Ellipse
              cx="22" cy={i * 75 + 48}
              rx="5" ry="8" fill="#8CB86B"
            />
          </G>
        )
      )}
    </G>
  );
}

function Scene({ game }) {
  const width = game.width;
  const offset = -(game.distance * 0.14 % width);

  const gates = game.status === 'ready'
    ? [{
        id: -1,
        x: width * 0.8,
        y: 300,
        gap: 260,
        width: 90,
      }]
    : game.gates;

  const stars = game.status === 'ready'
    ? [
        { id: -1, x: width * 0.43, y: 300 },
        { id: -2, x: width * 0.7, y: 270 },
      ]
    : game.stars;

  return (
    <Svg
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      width="100%"
      height="100%"
      viewBox={`0 0 ${width} ${H}`}
      preserveAspectRatio="none"
    >
      <Defs>
        <LinearGradient
          id="sky"
          x1="0" y1="0" x2="0" y2="1"
        >
          <Stop offset="0" stopColor="#82D1E9" />
          <Stop offset="1" stopColor="#DEF0D6" />
        </LinearGradient>
      </Defs>

      <Rect
        width={width}
        height={H}
        fill="url(#sky)"
      />

      <Circle
        cx={width * 0.73}
        cy="80"
        r="31"
        fill="#FFFAE0"
        opacity="0.6"
      />

      {Array.from(
        { length: Math.ceil(width / 250) + 1 },
        (_, i) => {
          const cycle = width + 250;
          const x = (
            (
              i * 250 - game.distance * 0.04
            ) % cycle + cycle
          ) % cycle - 100;

          return (
            <G
              key={i}
              transform={`translate(${x},${150 + i % 3 * 82})`}
              fill="#FFFEF0"
              opacity="0.85"
            >
              <Ellipse
                cx="0" cy="10"
                rx="60" ry="15"
              />
              <Circle cx="-25" cy="0" r="23" />
              <Circle cx="7" cy="-10" r="30" />
              <Circle cx="34" cy="2" r="21" />
            </G>
          );
        }
      )}

      {[0, 1, 2].map(i => (
        <G
          key={i}
          transform={
            `translate(${offset + i * width},0) ` +
            `scale(${width / 1000},1)`
          }
        >
          <Path
            d="M0 480Q130 390 250 470Q380 410 500 465Q650 380 780 455Q900 400 1000 470V600H0Z"
            fill="#95C8C5"
          />
          <Path
            d="M0 510Q160 440 340 510Q490 460 650 505Q830 445 1000 505V600H0Z"
            fill="#79B5AA"
          />
          <Path
            d="M0 548Q210 480 400 545Q650 590 1000 525V600H0Z"
            fill="#BEDA99"
          />
          <Path
            d="M0 585Q200 540 440 584Q690 515 1000 565V600H0Z"
            fill="#88BE91"
          />
        </G>
      ))}

      {gates.map(gate => (
        <G key={gate.id}>
          <Rock
            x={gate.x}
            y={gate.y - gate.gap / 2}
            height={gate.y - gate.gap / 2}
            flip
          />

          <Rock
            x={gate.x}
            y={gate.y + gate.gap / 2}
            height={H - gate.y - gate.gap / 2}
          />
        </G>
      ))}

      {stars
        .filter(star => !star.taken)
        .map(star => (
          <G
            key={star.id}
            transform={`translate(${star.x},${star.y})`}
          >
            <Circle
              r="23"
              fill="#FFF7A6"
              opacity="0.4"
            />

            <Path
              d="M0-14 4-4 15-3 7 4 9 14 0 9-9 14-7 4-15-3-4-4Z"
              fill="#FFC84E"
              stroke="#FFFEDE"
              strokeWidth="2"
            />
          </G>
        ))}

      <G transform={`translate(${game.x},${game.y})`}>
        <Path
          d="M-18-5C-25-37 25-37 18-5Q15 8 5 15H-5Q-15 8-18-5Z"
          fill="#FFE8CA"
        />

        <Path
          d="M-3-29Q-21-19-9 7L-4 15H-8Q-23-1-18-16Q-14-27-3-29ZM3-29Q21-19 9 7L4 15H8Q23-1 18-16Q14-27 3-29Z"
          fill="#ED7E6B"
        />

        <Path
          d="M-2-29Q-7-8-1 15H2Q8-8 2-29Z"
          fill="#EE9278"
        />

        <Path
          d="M-6 15-4 23M6 15 4 23"
          stroke="#AA7855"
        />

        <Rect
          x="-6" y="22"
          width="12" height="8"
          rx="2"
          fill="#B67F52"
        />
      </G>
    </Svg>
  );
}

// ────────── 공통 UI ──────────

function Button({
  label,
  onPress,
  secondary = false,
  style,
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [
        s.button,
        secondary && s.secondaryButton,
        pressed && { opacity: 0.75 },
        style,
      ]}
    >
      <Text
        style={[
          s.buttonText,
          secondary && { color: '#356550' },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function RunStats({ game }) {
  return (
    <View style={s.stats}>
      <View style={s.stat}>
        <Text style={s.statLabel}>
          이번 비행 점수
        </Text>
        <Text style={s.points}>
          {game.score}점
        </Text>
      </View>

      <View style={s.statDivider} />

      <View style={s.stat}>
        <Text style={s.statLabel}>
          비행 시간
        </Text>
        <Text style={s.statTime}>
          {clock(game.time)}
        </Text>
      </View>
    </View>
  );
}

function HistoryNotice({ history }) {
  if (history.readError || history.saveError) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="기록 다시 시도"
        onPress={history.retry}
        style={s.noticeButton}
      >
        <Text style={s.noticeText}>
          {history.saveError
            ? '기록 저장에 실패했어요. 눌러서 다시 시도'
            : '일부 기록을 불러오지 못했어요. 눌러서 다시 시도'}
        </Text>
      </Pressable>
    );
  }

  if (history.pending > 0) {
    return (
      <Text style={s.cardNote}>
        기록 저장 중...
      </Text>
    );
  }

  return null;
}

// ────────── 게임 화면 ──────────

function GameApp() {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const compact = height < 520;

  const history = useRunHistory();
  const addRun = history.add;

  const ranked = useMemo(
    () => rankRuns(history.records),
    [history.records]
  );

  const [game, setGame] = useState(
    () => newGame(1000)
  );

  const gameRef = useRef(game);
  const layoutWidthRef = useRef(1000);
  const effortRef = useRef(REST);
  const sensor = useRef({active:false, time:0});
  const lastFrameRef = useRef(null);
  const sessionRef = useRef(null);
  const sequenceRef = useRef(0);

  const [helpOpen, setHelpOpen] = useState(false);
  const [rankingOpen, setRankingOpen] = useState(false);

  const publish = useCallback(() => {
    setGame({ ...gameRef.current });
  }, []);

  const finish = useCallback(reason => {
    const record = closeRun(
      sessionRef.current,
      gameRef.current,
      reason
    );

    if (record) {
      addRun(record);
    }
  }, [addRun]);

  const pause = useCallback(() => {
    if (
      gameRef.current.status !== 'playing'
    ) {
      return;
    }

    gameRef.current.status = 'paused';
    effortRef.current = REST;
    lastFrameRef.current = null;
    publish();
  }, [publish]);

  const run = useCallback(() => {
    const status = gameRef.current.status;

    if (
      status === 'playing' ||
      status === 'paused'
    ) {
      return;
    }

    if (status === 'over') {
      finish('collision');
    }

    sequenceRef.current++;

    sessionRef.current = {
      id:
        Date.now().toString(36) + '-' +
        sequenceRef.current + '-' +
        Math.random().toString(36).slice(2, 10),
      finished: false,
    };

    gameRef.current = newGame(
      layoutWidthRef.current
    );

    gameRef.current.status = 'playing';
    effortRef.current = REST;
    lastFrameRef.current = null;
    publish();
  }, [finish, publish]);

  const resume = useCallback(() => {
    if (
      gameRef.current.status !== 'paused'
    ) {
      return;
    }

    gameRef.current.status = 'playing';
    effortRef.current = REST;
    lastFrameRef.current = null;
    publish();
  }, [publish]);

  const exit = useCallback(() => {
    const status = gameRef.current.status;

    if (
      status === 'playing' ||
      status === 'paused'
    ) {
      finish('quit');
    } else if (status === 'over') {
      finish('collision');
    }

    sessionRef.current = null;
    effortRef.current = REST;
    lastFrameRef.current = null;

    gameRef.current = newGame(
      layoutWidthRef.current
    );

    publish();
  }, [finish, publish]);

  useEffect(() => {
    let frame;

    const tick = now => {
      const dt =
        lastFrameRef.current === null
          ? 0
          : (
              now - lastFrameRef.current
            ) / 1000;

      lastFrameRef.current = now;

      if (
        gameRef.current.status === 'playing'
      ) {
        step(
          gameRef.current,
          dt,
          sensor.current.active && Date.now() - sensor.current.time < 600 ? 1 : effortRef.current
        );

        if (
          gameRef.current.status === 'over'
        ) {
          finish('collision');
        }

        publish();
      }

      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);

    const subscription =
      AppState.addEventListener(
        'change',
        state => {
          if (state !== 'active') {
            pause();
          }
        }
      );

    const blur = () => pause();

    if (Platform.OS === 'web') {
      window.addEventListener('blur', blur);
    }

    return () => {
      cancelAnimationFrame(frame);
      subscription.remove();

      if (Platform.OS === 'web') {
        window.removeEventListener(
          'blur',
          blur
        );
      }
    };
  }, [finish, pause, publish]);

  const playing = game.status === 'playing';
  const home = game.status === 'ready';
  const paused = game.status === 'paused';
  const over = game.status === 'over';

  const best = ranked.length
    ? ranked[0].score
    : 0;

  const currentRank = ranked.findIndex(
    record =>
      record.id === sessionRef.current?.id
  ) + 1;

  const openRanking = () => {
    pause();
    setRankingOpen(true);
  };

  const openHelp = () => {
    pause();
    setHelpOpen(true);
  };

  const safePadding = {
    paddingTop: Math.max(insets.top + 8, 20),
    paddingBottom: Math.max(insets.bottom + 8, 20),
    paddingLeft: Math.max(insets.left + 8, 20),
    paddingRight: Math.max(insets.right + 8, 20),
  };

  return (
    <View style={s.page}>
      <StatusBar hidden />

      <View
        style={s.board}
        onLayout={({
          nativeEvent: { layout },
        }) => {
          const width =
            layout.width /
            Math.max(1, layout.height) * H;

          if (
            Math.abs(
              width -
              layoutWidthRef.current
            ) <= 1
          ) {
            return;
          }

          layoutWidthRef.current = width;

          if (
            gameRef.current.status === 'ready'
          ) {
            gameRef.current = newGame(width);
            publish();
          } else if (
            gameRef.current.status === 'playing'
          ) {
            pause();
          }
        }}
      >
        <Scene game={game} />

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="누르면 상승, 놓으면 하강"
          disabled={!playing}
          onPressIn={() => {
            effortRef.current = 1;
          }}
          onPressOut={() => {
            effortRef.current = REST;
          }}
          style={StyleSheet.absoluteFill}
        />

        <View
          pointerEvents="box-none"
          style={[
            s.hud,
            {
              top: insets.top + 12,
              left: insets.left + 15,
              right: insets.right + 15,
            },
          ]}
        >
          <View
            pointerEvents="none"
            style={s.scorePill}
          >
            <Text style={s.scoreText}>
              ✦{' '}
              {String(game.score)
                .padStart(2, '0')}
            </Text>
          </View>

          <View
            pointerEvents="none"
            style={s.timer}
          >
            <Text style={s.timerLabel}>
              비행 시간
            </Text>

            <Text style={s.timerValue}>
              {clock(game.time)}
            </Text>
          </View>

          {playing ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="일시정지"
              onPress={pause}
              style={s.pause}
            >
              <Text style={s.pauseText}>
                Ⅱ
              </Text>
            </Pressable>
          ) : (
            <View
              pointerEvents="none"
              style={{
                width: 42,
                height: 42,
              }}
            />
          )}
        </View>

        {!playing && (
          <View
            style={[
              s.overlay,
              safePadding,
            ]}
          >
            <ScrollView
              style={{
                maxHeight: '100%',
                width: '100%',
              }}
              contentContainerStyle={
                s.overlayContent
              }
              showsVerticalScrollIndicator={false}
            >
              <View
                style={[
                  s.card,
                  compact && {
                    padding: 18,
                  },
                ]}
              >
                <Text style={s.eyebrow}>
                  {home
                    ? '오늘의 작은 모험'
                    : paused
                    ? 'PAUSED'
                    : 'FLIGHT COMPLETE'}
                </Text>

                <Text
                  style={[
                    s.cardTitle,
                    home && s.homeTitle,
                    compact && !home && {
                      fontSize: 24,
                    },
                  ]}
                >
                  {home
                    ? 'RE:FLOAT'
                    : paused
                    ? '일시정지'
                    : '비행이 끝났어요'}
                </Text>

                {home ? (
                  <Text style={s.description}>
                    화면을 누르면 상승, 놓으면 하강해요.
                    {'\n'}
                    바위를 피해 별을 모아보세요.
                  </Text>
                ) : (
                  <RunStats game={game} />
                )}

                <View style={s.buttonRow}>
                  <Button
                    label={
                      home
                        ? '비행 시작'
                        : paused
                        ? '계속하기'
                        : '다시하기'
                    }
                    onPress={
                      paused ? resume : run
                    }
                    style={{ flex: 1 }}
                  />

                  <Button
                    label={
                      home
                        ? '랭킹 보기'
                        : '종료'
                    }
                    onPress={
                      home
                        ? openRanking
                        : exit
                    }
                    secondary
                    style={{ flex: 1 }}
                  />
                </View>

                {home && (
                  <>
                    <Text style={s.cardNote}>
                      {history.loading
                        ? '기록 불러오는 중...'
                        : `최고 ${best}점 · 총 ${ranked.length}회 비행`}
                    </Text>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="플레이 방법"
                      onPress={openHelp}
                      style={s.textButton}
                    >
                      <Text
                        style={s.textButtonText}
                      >
                        플레이 방법
                      </Text>
                    </Pressable>
                  </>
                )}

                {paused && (
                  <>
                    <Text style={s.cardNote}>
                      종료하면 현재 점수가 기록됩니다.
                    </Text>

                    <View style={s.menuLinks}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="랭킹 보기"
                        onPress={openRanking}
                        style={s.textButton}
                      >
                        <Text
                          style={s.textButtonText}
                        >
                          랭킹 보기
                        </Text>
                      </Pressable>

                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="플레이 방법"
                        onPress={openHelp}
                        style={s.textButton}
                      >
                        <Text
                          style={s.textButtonText}
                        >
                          플레이 방법
                        </Text>
                      </Pressable>
                    </View>
                  </>
                )}

                {over && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="이번 기록 랭킹 보기"
                    onPress={openRanking}
                    style={s.textButton}
                  >
                    <Text
                      style={s.textButtonText}
                    >
                      {currentRank > 0
                        ? `랭킹 보기 · 현재 ${currentRank}위`
                        : '랭킹 보기'}
                    </Text>
                  </Pressable>
                )}

                <HistoryNotice
                  history={history}
                />
              </View>
            </ScrollView>
          </View>
        )}
      </View>
      {Platform.OS === "web" && <Sensor signal={sensor} visible={home} />}

      <Modal
        visible={rankingOpen}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() =>
          setRankingOpen(false)
        }
      >
        <View
          style={[
            s.modal,
            safePadding,
          ]}
        >
          <View style={s.rankingCard}>
            <View style={s.modalHeading}>
              <Text style={s.modalTitle}>
                이 기기 랭킹
              </Text>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="랭킹 닫기"
                onPress={() =>
                  setRankingOpen(false)
                }
                style={s.closeButton}
              >
                <Text style={s.closeText}>
                  ✕
                </Text>
              </Pressable>
            </View>

            <Text style={s.rankingCaption}>
              점수순 · 동점이면 비행 시간순
              {' · '}
              총 {ranked.length}판
            </Text>

            <FlatList
              data={ranked}
              keyExtractor={item => item.id}
              style={s.rankingList}
              contentContainerStyle={{
                paddingBottom: 8,
              }}
              ListEmptyComponent={
                <Text style={s.emptyText}>
                  {history.loading
                    ? '기록을 불러오고 있어요.'
                    : '아직 기록이 없어요.\n첫 비행에 도전해 보세요!'}
                </Text>
              }
              renderItem={({
                item,
                index,
              }) => (
                <View
                  style={[
                    s.rankRow,
                    index < 3 && {
                      backgroundColor:
                        '#F0F4DF',
                    },
                  ]}
                >
                  <Text
                    style={[
                      s.rankNumber,
                      index === 0 && {
                        color: '#BF942E',
                      },
                    ]}
                  >
                    {index + 1}
                  </Text>

                  <View style={{ flex: 1 }}>
                    <View
                      style={s.rankScoreRow}
                    >
                      <Text
                        style={s.rankScore}
                      >
                        {item.score}점
                      </Text>

                      <Text
                        style={s.rankTime}
                      >
                        {clock(item.seconds)}
                      </Text>
                    </View>

                    <Text style={s.rankDate}>
                      {formatDate(item.endedAt)}
                      {' · '}
                      {item.reason === 'quit'
                        ? '직접 종료'
                        : '충돌'}
                    </Text>
                  </View>
                </View>
              )}
            />

            <HistoryNotice
              history={history}
            />

            <Button
              label="닫기"
              onPress={() =>
                setRankingOpen(false)
              }
              secondary
              style={{ marginTop: 8 }}
            />
          </View>
        </View>
      </Modal>

      <Modal
        visible={helpOpen}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() =>
          setHelpOpen(false)
        }
      >
        <View
          style={[
            s.modal,
            safePadding,
          ]}
        >
          <View style={s.helpCard}>
            <View style={s.modalHeading}>
              <Text style={s.modalTitle}>
                이렇게 날아요
              </Text>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="도움말 닫기"
                onPress={() =>
                  setHelpOpen(false)
                }
                style={s.closeButton}
              >
                <Text style={s.closeText}>
                  ✕
                </Text>
              </Pressable>
            </View>

            <ScrollView>
              <Text style={s.helpCopy}>
                ① 화면을 누르고 있으면 상승해요.
                {'\n\n'}
                ② 손을 떼면 천천히 하강해요.
                {'\n\n'}
                ③ 별 하나는 1점이에요. 바위나 화면
                위·아래 끝에 닿으면 게임이 끝나요.
                {'\n\n'}
                ④ 제한시간은 없어요. 10초마다 속도
                증가와 통로 축소가 번갈아 반복돼요.
                {'\n\n'}
                ⑤ 일시정지에서 종료를 누르면 현재
                점수를 저장하고 홈 화면으로 돌아가요.
                {'\n\n'}
                끝난 게임은 이 기기에 저장되며,
                랭킹에서 점수와 비행 시간을
                확인할 수 있어요.
              </Text>

              <Button
                label="알겠어요"
                onPress={() =>
                  setHelpOpen(false)
                }
              />
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider style={{ flex: 1 }}>
      <GameApp />
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  page: {
    flex: 1,
    backgroundColor: '#82D1E9',
  },
  board: {
    flex: 1,
    overflow: 'hidden',
    backgroundColor: '#82D1E9',
  },
  hud: {
    position: 'absolute',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  scorePill: {
    height: 38,
    paddingHorizontal: 14,
    backgroundColor: '#FFFCDEEE',
    borderRadius: 22,
    justifyContent: 'center',
  },
  scoreText: {
    fontSize: 18,
    fontWeight: '700',
    color: '#7A7246',
  },
  pause: {
    height: 42,
    width: 42,
    borderRadius: 15,
    backgroundColor: '#F7FFF0DD',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pauseText: {
    fontSize: 20,
    fontWeight: '700',
    color: '#476B59',
  },
  timer: {
    position: 'absolute',
    left: '50%',
    marginLeft: -55,
    width: 110,
    alignItems: 'center',
  },
  timerLabel: {
    fontSize: 9,
    color: '#527C78',
  },
  timerValue: {
    color: '#295D62',
    fontSize: 27,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#D5E9D422',
  },
  overlayContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  card: {
    width: 350,
    maxWidth: '100%',
    padding: 25,
    borderRadius: 23,
    backgroundColor: '#FAFDF1F5',
  },
  eyebrow: {
    color: '#8BA171',
    fontSize: 10,
    letterSpacing: 1.3,
    fontWeight: '600',
  },
  cardTitle: {
    color: '#2B5745',
    fontSize: 27,
    fontWeight: '700',
    marginTop: 10,
    marginBottom: 14,
  },
  homeTitle: {
    fontSize: 33,
    fontWeight: '800',
    letterSpacing: 3,
    color: '#245C4C',
  },
  description: {
    fontSize: 12,
    color: '#829278',
    lineHeight: 21,
    marginBottom: 18,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 8,
  },
  button: {
    minHeight: 46,
    paddingHorizontal: 12,
    borderRadius: 13,
    backgroundColor: '#237E6E',
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButton: {
    backgroundColor: '#E5EDD8',
  },
  buttonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  cardNote: {
    marginTop: 12,
    fontSize: 10,
    lineHeight: 17,
    textAlign: 'center',
    color: '#8B9A7D',
  },
  textButton: {
    minHeight: 36,
    marginTop: 6,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textButtonText: {
    color: '#5D8264',
    fontSize: 12,
    fontWeight: '600',
  },
  menuLinks: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 18,
  },
  stats: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 16,
  },
  stat: {
    flex: 1,
    alignItems: 'center',
  },
  statLabel: {
    fontSize: 10,
    color: '#8A997B',
    marginBottom: 6,
  },
  points: {
    fontSize: 34,
    fontWeight: '700',
    color: '#2A725A',
    fontVariant: ['tabular-nums'],
  },
  statTime: {
    fontSize: 25,
    fontWeight: '600',
    color: '#536E50',
    fontVariant: ['tabular-nums'],
  },
  statDivider: {
    width: 1,
    height: 40,
    backgroundColor: '#DCE6CF',
  },
  noticeButton: {
    paddingVertical: 9,
    marginTop: 5,
  },
  noticeText: {
    fontSize: 10,
    lineHeight: 17,
    color: '#AA6D46',
    textAlign: 'center',
  },
  modal: {
    flex: 1,
    backgroundColor: '#173C3466',
    alignItems: 'center',
    justifyContent: 'center',
  },
  rankingCard: {
    width: 440,
    maxWidth: '100%',
    maxHeight: '92%',
    padding: 20,
    borderRadius: 23,
    backgroundColor: '#F9FCF0',
  },
  helpCard: {
    width: 400,
    maxWidth: '100%',
    maxHeight: '92%',
    padding: 22,
    borderRadius: 23,
    backgroundColor: '#F9FCF0',
  },
  modalHeading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitle: {
    fontSize: 23,
    fontWeight: '700',
    color: '#2B5745',
  },
  closeButton: {
    minWidth: 38,
    minHeight: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeText: {
    fontSize: 19,
    color: '#6B8564',
  },
  rankingCaption: {
    fontSize: 10,
    color: '#8A997B',
    lineHeight: 18,
    marginTop: 4,
    marginBottom: 12,
  },
  rankingList: {
    flexGrow: 0,
    flexShrink: 1,
  },
  rankRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    marginBottom: 7,
    borderRadius: 13,
    backgroundColor: '#EDF3E5',
  },
  rankNumber: {
    width: 30,
    textAlign: 'center',
    fontSize: 18,
    fontWeight: '700',
    color: '#7D9470',
  },
  rankScoreRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  rankScore: {
    fontSize: 18,
    fontWeight: '700',
    color: '#38694E',
  },
  rankTime: {
    fontSize: 12,
    color: '#6D8763',
    fontVariant: ['tabular-nums'],
  },
  rankDate: {
    fontSize: 9,
    lineHeight: 16,
    color: '#91A082',
    marginTop: 3,
  },
  emptyText: {
    textAlign: 'center',
    color: '#8A997B',
    fontSize: 13,
    lineHeight: 23,
    paddingVertical: 30,
  },
  helpCopy: {
    color: '#6E8469',
    fontSize: 13,
    lineHeight: 22,
    marginTop: 15,
    marginBottom: 22,
  },
});