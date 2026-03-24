const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();

const SUITS = ['spades', 'hearts', 'clubs', 'diamonds'];
const SUIT_COLOR = { spades: 'black', hearts: 'red', clubs: 'black', diamonds: 'red' };
const STARTING_CHIPS = 350;
const POT_SIZE = 200; // always 200 regardless of player count
const GAME_DURATION_MS = 4 * 60 * 1000;

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function setupDeck() {
  const suitOrder = shuffle(SUITS);
  const counts = {
    [suitOrder[0]]: 12,
    [suitOrder[1]]: 8,
    [suitOrder[2]]: 10,
    [suitOrder[3]]: 10,
  };
  const twelvesuit = suitOrder[0];
  const color = SUIT_COLOR[twelvesuit];
  const goalSuit = SUITS.find(s => s !== twelvesuit && SUIT_COLOR[s] === color);
  const deck = shuffle(SUITS.flatMap(s => Array(counts[s]).fill(s)));
  return { deck, counts, goalSuit };
}

function startNewRound(room) {
  const { deck, counts, goalSuit } = setupDeck();
  const n = room.players.length;
  const ante = Math.floor(POT_SIZE / n);
  const actualPot = ante * n;

  const handsArr = room.players.map(() => Object.fromEntries(SUITS.map(s => [s, 0])));
  deck.forEach((card, j) => { handsArr[j % n][card]++; });

  // Carry chips from previous round or init fresh
  const prevChips = room.game
    ? { ...room.game.chips }
    : Object.fromEntries(room.players.map(p => [p.id, STARTING_CHIPS]));

  // Deduct ante
  room.players.forEach(p => {
    prevChips[p.id] = Math.max(0, (prevChips[p.id] ?? STARTING_CHIPS) - ante);
  });

  room.state = 'playing';
  room.roundNum = (room.roundNum || 0) + 1;
  room.game = {
    goalSuit,
    counts,
    hands: Object.fromEntries(room.players.map((p, i) => [p.id, handsArr[i]])),
    chips: prevChips,
    pot: actualPot,
    ante,
    market: Object.fromEntries(SUITS.map(s => [s, { bid: null, ask: null }])),
    log: [],
    startTime: Date.now(),
  };

  clearTimeout(room.timer);
  room.timer = setTimeout(() => {
    if (room.state === 'playing') endGame(room, 'time');
  }, GAME_DURATION_MS);
}

function endGame(room, reason) {
  clearTimeout(room.timer);
  room.state = 'ended';
  const g = room.game;
  const { goalSuit, counts } = g;
  let remainingPot = g.pot;

  // Step 1: pay 10 chips per goal suit card from pot
  const goalCards = {};
  room.players.forEach(p => {
    goalCards[p.id] = g.hands[p.id]?.[goalSuit] ?? 0;
    const perCard = goalCards[p.id] * 10;
    g.chips[p.id] = (g.chips[p.id] ?? 0) + perCard;
    remainingPot -= perCard;
  });

  // Step 2: remainder of pot goes to plurality holder(s)
  if (remainingPot > 0) {
    const maxCards = Math.max(...Object.values(goalCards));
    if (maxCards > 0) {
      const winners = room.players.filter(p => goalCards[p.id] === maxCards);
      const share = Math.floor(remainingPot / winners.length);
      winners.forEach(p => { g.chips[p.id] = (g.chips[p.id] ?? 0) + share; });
      // Any remainder from rounding goes to first winner
      const leftover = remainingPot - share * winners.length;
      if (leftover > 0) g.chips[winners[0].id] += leftover;
    }
    // If maxCards === 0 (nobody has any goal suit cards): pot stays in house (rare edge case)
  }

  io.to(room.id).emit('gameEnded', {
    goalSuit,
    counts,
    hands: g.hands,
    goalCards,
    finalChips: g.chips,
    players: room.players,
    reason,
    roundNum: room.roundNum,
    pot: g.pot,
    ante: g.ante,
  });
}

function getStateFor(room, playerId) {
  const g = room.game;
  if (!g) return null;
  const othersCardCount = {};
  room.players.forEach(p => {
    if (p.id !== playerId) {
      othersCardCount[p.id] = Object.values(g.hands[p.id] || {}).reduce((a, b) => a + b, 0);
    }
  });
  return {
    myHand: g.hands[playerId] || {},
    othersCardCount,
    chips: g.chips,
    pot: g.pot,
    ante: g.ante,
    market: g.market,
    log: g.log.slice(0, 40),
    startTime: g.startTime,
    duration: GAME_DURATION_MS,
    roundNum: room.roundNum,
  };
}

function pushState(room) {
  room.players.forEach(p => {
    const sock = io.sockets.sockets.get(p.id);
    if (sock) sock.emit('gameState', getStateFor(room, p.id));
  });
}

function cleanMarket(room) {
  const g = room.game;
  SUITS.forEach(suit => {
    const ask = g.market[suit].ask;
    if (ask && (g.hands[ask.playerId]?.[suit] ?? 0) <= 0) {
      g.market[suit].ask = null;
    }
  });
}

function addLog(room, msg) {
  room.game.log.unshift(msg);
  if (room.game.log.length > 80) room.game.log.pop();
}

function getRoom(socket) {
  const rid = socket.data?.roomId;
  return rid ? rooms.get(rid) : null;
}

function roomInfo(room) {
  return { id: room.id, host: room.host, players: room.players, state: room.state };
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name }) => {
    if (!name?.trim()) return;
    const id = Math.random().toString(36).slice(2, 8).toUpperCase();
    const room = {
      id,
      host: socket.id,
      players: [{ id: socket.id, name: name.trim() }],
      state: 'lobby',
      game: null,
      timer: null,
      roundNum: 0,
    };
    rooms.set(id, room);
    socket.join(id);
    socket.data = { roomId: id, name: name.trim() };
    socket.emit('joined', { roomId: id });
    io.to(id).emit('roomUpdate', roomInfo(room));
  });

  socket.on('joinRoom', ({ name, roomId }) => {
    if (!name?.trim() || !roomId?.trim()) return;
    const id = roomId.trim().toUpperCase();
    const room = rooms.get(id);
    if (!room) return socket.emit('err', 'Room not found');
    if (room.state !== 'lobby') return socket.emit('err', 'Game already started');
    if (room.players.length >= 5) return socket.emit('err', 'Room full (max 5 players)');
    if (room.players.some(p => p.name.toLowerCase() === name.trim().toLowerCase()))
      return socket.emit('err', 'Name already taken');

    room.players.push({ id: socket.id, name: name.trim() });
    socket.join(id);
    socket.data = { roomId: id, name: name.trim() };
    socket.emit('joined', { roomId: id });
    io.to(id).emit('roomUpdate', roomInfo(room));
  });

  socket.on('startGame', () => {
    const room = getRoom(socket);
    if (!room || room.host !== socket.id || room.state !== 'lobby') return;
    if (room.players.length < 4) return socket.emit('err', 'Need at least 4 players to start');

    startNewRound(room);
    room.players.forEach(p => {
      const sock = io.sockets.sockets.get(p.id);
      if (sock) sock.emit('gameStarted', { players: room.players, host: room.host, roundNum: room.roundNum });
    });
    pushState(room);
  });

  socket.on('placeBid', ({ suit, price }) => {
    const room = getRoom(socket);
    if (!room?.game || room.state !== 'playing') return;
    price = Math.round(Number(price));
    if (!SUITS.includes(suit) || !isFinite(price) || price < 1 || price > 9999) return;

    const g = room.game;
    const mkt = g.market[suit];
    const pid = socket.id;
    const name = socket.data.name;

    if ((g.chips[pid] ?? 0) < price)
      return socket.emit('err', `Not enough chips (have ${g.chips[pid]})`);
    if (mkt.ask && price >= mkt.ask.price)
      return socket.emit('err', 'Bid would cross ask — just buy instead');
    if (mkt.bid && mkt.bid.playerId !== pid && price <= mkt.bid.price)
      return socket.emit('err', `Must bid above current ${mkt.bid.price}`);

    mkt.bid = { price, playerId: pid, name };
    addLog(room, `${name} bids ${price} for ${suit}`);
    pushState(room);
  });

  socket.on('placeAsk', ({ suit, price }) => {
    const room = getRoom(socket);
    if (!room?.game || room.state !== 'playing') return;
    price = Math.round(Number(price));
    if (!SUITS.includes(suit) || !isFinite(price) || price < 1 || price > 9999) return;

    const g = room.game;
    const mkt = g.market[suit];
    const pid = socket.id;
    const name = socket.data.name;

    if ((g.hands[pid]?.[suit] ?? 0) <= 0)
      return socket.emit('err', `You have no ${suit} to offer`);
    if (mkt.bid && price <= mkt.bid.price)
      return socket.emit('err', 'Ask would cross bid — just sell instead');
    if (mkt.ask && mkt.ask.playerId !== pid && price >= mkt.ask.price)
      return socket.emit('err', `Must ask below current ${mkt.ask.price}`);

    mkt.ask = { price, playerId: pid, name };
    addLog(room, `${name} offers ${suit} at ${price}`);
    pushState(room);
  });

  socket.on('cancelBid', ({ suit }) => {
    const room = getRoom(socket);
    if (!room?.game || room.state !== 'playing') return;
    const mkt = room.game.market[suit];
    if (mkt.bid?.playerId === socket.id) {
      mkt.bid = null;
      pushState(room);
    }
  });

  socket.on('cancelAsk', ({ suit }) => {
    const room = getRoom(socket);
    if (!room?.game || room.state !== 'playing') return;
    const mkt = room.game.market[suit];
    if (mkt.ask?.playerId === socket.id) {
      mkt.ask = null;
      pushState(room);
    }
  });

  socket.on('buy', ({ suit }) => {
    const room = getRoom(socket);
    if (!room?.game || room.state !== 'playing') return;

    const g = room.game;
    const mkt = g.market[suit];
    const buyerId = socket.id;
    const buyerName = socket.data.name;

    if (!mkt.ask) return socket.emit('err', 'No offer to buy');
    if (mkt.ask.playerId === buyerId) return socket.emit('err', "Can't buy your own offer");

    const { price, playerId: sellerId, name: sellerName } = mkt.ask;
    if ((g.chips[buyerId] ?? 0) < price)
      return socket.emit('err', `Not enough chips (need ${price})`);
    if ((g.hands[sellerId]?.[suit] ?? 0) <= 0) {
      mkt.ask = null;
      pushState(room);
      return socket.emit('err', 'Seller had no cards — offer cancelled');
    }

    g.chips[buyerId] -= price;
    g.chips[sellerId] += price;
    g.hands[buyerId][suit]++;
    g.hands[sellerId][suit]--;
    mkt.ask = null;
    if (mkt.bid?.playerId === buyerId) mkt.bid = null;

    cleanMarket(room);
    addLog(room, `${buyerName} buys ${suit} from ${sellerName} @ ${price}`);
    pushState(room);
  });

  socket.on('sell', ({ suit }) => {
    const room = getRoom(socket);
    if (!room?.game || room.state !== 'playing') return;

    const g = room.game;
    const mkt = g.market[suit];
    const sellerId = socket.id;
    const sellerName = socket.data.name;

    if (!mkt.bid) return socket.emit('err', 'No bid to sell to');
    if (mkt.bid.playerId === sellerId) return socket.emit('err', "Can't sell to your own bid");

    const { price, playerId: buyerId, name: buyerName } = mkt.bid;
    if ((g.chips[buyerId] ?? 0) < price) {
      mkt.bid = null;
      pushState(room);
      return socket.emit('err', 'Buyer has no chips — bid cancelled');
    }
    if ((g.hands[sellerId]?.[suit] ?? 0) <= 0)
      return socket.emit('err', `You have no ${suit} to sell`);

    g.chips[buyerId] -= price;
    g.chips[sellerId] += price;
    g.hands[buyerId][suit]++;
    g.hands[sellerId][suit]--;
    mkt.bid = null;
    if (mkt.ask?.playerId === sellerId) mkt.ask = null;

    cleanMarket(room);
    addLog(room, `${sellerName} sells ${suit} to ${buyerName} @ ${price}`);
    pushState(room);
  });

  // Play another round (carry chips)
  socket.on('nextRound', () => {
    const room = getRoom(socket);
    if (!room || room.host !== socket.id || room.state !== 'ended') return;

    startNewRound(room);
    room.players.forEach(p => {
      const sock = io.sockets.sockets.get(p.id);
      if (sock) sock.emit('gameStarted', { players: room.players, host: room.host, roundNum: room.roundNum });
    });
    pushState(room);
  });

  // Back to lobby (reset chips)
  socket.on('newGame', () => {
    const room = getRoom(socket);
    if (!room || room.host !== socket.id || room.state !== 'ended') return;
    room.state = 'lobby';
    room.game = null;
    room.roundNum = 0;
    io.to(room.id).emit('roomUpdate', roomInfo(room));
  });

  socket.on('disconnect', () => {
    const room = getRoom(socket);
    if (!room) return;

    const wasPlaying = room.state === 'playing';
    room.players = room.players.filter(p => p.id !== socket.id);

    if (room.players.length === 0) {
      clearTimeout(room.timer);
      rooms.delete(room.id);
      return;
    }

    if (room.host === socket.id) room.host = room.players[0].id;

    if (wasPlaying && room.game) {
      SUITS.forEach(suit => {
        const mkt = room.game.market[suit];
        if (mkt.bid?.playerId === socket.id) mkt.bid = null;
        if (mkt.ask?.playerId === socket.id) mkt.ask = null;
      });
      addLog(room, `${socket.data?.name || 'A player'} left the game`);
      pushState(room);
    } else {
      io.to(room.id).emit('roomUpdate', roomInfo(room));
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Figgie running on http://localhost:${PORT}`));
