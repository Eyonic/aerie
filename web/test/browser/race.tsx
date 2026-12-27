import React from 'react';
import { createRoot } from 'react-dom/client';
import { RaceRoad } from '../../src/pages/steprace/Race';
import { GameContext, type Game } from '../../src/pages/steprace/ui';
import { themePalette } from '../../src/lib/steprace-cosmetics';
import { FxStyles } from '../../src/lib/steprace-fx';
import '../../src/styles/index.css';

const theme = new URLSearchParams(location.search).get('theme') || 'night';
const users = [900, 400, 1, 0].map((total, index) => ({ id: index + 1, username: `p${index}`, displayName: `A very long member name ${index}`, avatarColor: '#de7a4a', avatarUrl: null, me: index === 1, total, daily: [{ day: '2026-12-01', steps: total }], best: null, reachedGoalAt: null, equipped: { emote: 'emote_wave' } }));
const game = { me: null, v2: true, setMe() {}, openPerson() {} } as unknown as Game;
createRoot(document.getElementById('root')!).render(<GameContext.Provider value={game}><FxStyles />
  <RaceRoad race={{ month: '2026-12', daysInMonth: 31, dayOfMonth: 2, goal: 1000, users, previous: { month: '2026-11', podium: [] } }} theme={themePalette(`theme_${theme}`)} />
  <div style={{ height: 1500 }} />
</GameContext.Provider>);
