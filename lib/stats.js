// lib/stats.js - Shared statistics engine for UTR Stats.
//
// Consumes matches already cleaned by lib/match-parser.js (ISO dates, parsed
// sets, reliable `won` flags) and computes every stat the site displays.
// Runs in Node (generator, tests) and the browser (client-side windowing):
//   Node:    const Stats = require("./lib/stats");
//   Browser: <script src="lib/stats.js"></script> -> window.UTRStats

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.UTRStats = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MONTH_NAMES = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];

  // ---------------------------------------------------------------------
  // Date windows
  // ---------------------------------------------------------------------

  // window: "all" | "12mo" | "ytd" | "6mo" | "3mo" | "1mo" | { year: 2025 }
  function windowRange(window, now) {
    now = now ? new Date(now) : new Date();
    if (!window || window === "all") return { from: null, to: null };
    if (typeof window === "object" && window.year) {
      return {
        from: new Date(window.year, 0, 1),
        to: new Date(window.year, 11, 31, 23, 59, 59),
      };
    }
    const months = { "12mo": 12, "6mo": 6, "3mo": 3, "1mo": 1 }[window];
    if (months) {
      const from = new Date(now);
      from.setMonth(from.getMonth() - months);
      return { from, to: now };
    }
    if (window === "ytd") {
      return { from: new Date(now.getFullYear(), 0, 1), to: now };
    }
    return { from: null, to: null };
  }

  function filterMatches(matches, window, now) {
    const { from, to } = windowRange(window, now);
    if (!from && !to) return matches.slice();
    return matches.filter((m) => {
      if (!m.date || !/^\d{4}-\d{2}-\d{2}$/.test(m.date)) return false;
      const d = new Date(m.date + "T12:00:00");
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
  }

  function filterHistory(history, window, now) {
    const { from, to } = windowRange(window, now);
    if (!from && !to) return history.slice();
    return history.filter((h) => {
      if (!h.date) return false;
      const d = new Date(h.date + "T12:00:00");
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  function teamAvg(utrs) {
    const v = (utrs || []).filter((n) => n != null && n > 0);
    return v.length === 2 ? (v[0] + v[1]) / 2 : null;
  }

  // UTR's results API reports every player's rating as of the scrape, not
  // as of the match. Those current ratings are only a fair stand-in on
  // recent matches, so older matches are compared only when both sides
  // have match-time ratings (from rating histories).
  const CURRENT_RATING_MAX_AGE_DAYS = 365;

  function ratingsStillCurrent(m, ratingsAsOf) {
    if (!m.date || !/^\d{4}-\d{2}-\d{2}$/.test(m.date)) return false;
    const asOf = ratingsAsOf ? new Date(ratingsAsOf) : new Date();
    const ageDays = (asOf - new Date(m.date + "T12:00:00")) / 86400000;
    return ageDays <= CURRENT_RATING_MAX_AGE_DAYS;
  }

  // Ratings as shown next to a match (current at scrape time). Doubles:
  // team averages, the only fair figure for a team result.
  function displayUtrs(m) {
    const myTeam = teamAvg(m.myTeamUtrs);
    const oppTeam = teamAvg(m.oppTeamUtrs);
    if (myTeam != null && oppTeam != null) return { my: myTeam, opp: oppTeam };
    return {
      my: m.myUtr != null ? m.myUtr : null,
      opp: m.opponentUtr != null ? m.opponentUtr : null,
    };
  }

  // Rating pair used for higher/lower comparisons, best win/worst loss and
  // quality wins — never a mix of match-time and current ratings, so
  // differences compare like with like. basis: "matchTime" | "current" |
  // null (no fair comparison; the match is left out).
  function matchUtrs(m, ratingsAsOf) {
    if (m.myUtrBefore != null && m.opponentUtrBefore != null) {
      return { my: m.myUtrBefore, opp: m.opponentUtrBefore, basis: "matchTime" };
    }
    const shown = displayUtrs(m);
    if (shown.my == null || shown.opp == null || !ratingsStillCurrent(m, ratingsAsOf)) {
      return { my: null, opp: null, basis: null };
    }
    return { my: shown.my, opp: shown.opp, basis: "current" };
  }

  function stripParens(set) {
    return set.replace(/\([^)]*\)/g, "").trim();
  }

  function parseSetPair(set) {
    const parts = stripParens(set).split("-");
    if (parts.length !== 2) return null; // e.g. "Super TB"
    const a = parseInt(parts[0], 10);
    const b = parseInt(parts[1], 10);
    if (isNaN(a) || isNaN(b)) return null;
    return [a, b];
  }

  function isSuperTbSet(set, m) {
    if (set === "Super TB") return true;
    const pair = parseSetPair(set);
    if (!pair) return set === m.superTiebreak; // legacy placeholder
    if (pair[0] >= 10 || pair[1] >= 10) return true; // legacy points-in-set
    // A 1-0 / 0-1 set (optionally with points, e.g. "1-0(6)") is a super
    // tiebreak only when the match recorded one — distinguishes it from a
    // real 1-0 partial set in a retirement.
    const clean = stripParens(set);
    if (m.superTiebreak && (clean === "1-0" || clean === "0-1")) return true;
    return set === m.superTiebreak;
  }

  // Score line for display: keep the super-tiebreak's parenthetical points
  // (e.g. "1-0(6)"), strip any parens from other sets.
  function scoreLine(m) {
    return (m.sets || [])
      .map((s) => (isSuperTbSet(s, m) ? s : stripParens(s)))
      .join(" ");
  }

  // Set decided by a tiebreak: 7-6, a 4-3 short set or an 8-7 / 9-8 pro set.
  // The last three can also be a set cut short, so they need a completed
  // match, and 4-3 needs every set to be a short set.
  function isTiebreakSet([a, b], m) {
    const hi = Math.max(a, b);
    if (hi - Math.min(a, b) !== 1) return false;
    if (hi === 7) return true;
    if (m.isRetirement) return false;
    if (hi === 8 || hi === 9) return true;
    return hi === 4 && (m.sets || []).every((s) => {
      const pair = parseSetPair(s);
      return !pair || isSuperTbSet(s, m) || Math.max(...pair) === 4;
    });
  }

  // Minutes after midnight for "8:30 PM"; null when unknown ("12:00 AM" is
  // UTR's placeholder for that).
  function timeMinutes(time) {
    if (!time || /^12:00\s*AM$/i.test(time)) return null;
    const m = time.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
    if (!m) return null;
    const hour = (parseInt(m[1], 10) % 12) + (/PM/i.test(m[3]) ? 12 : 0);
    return hour * 60 + parseInt(m[2], 10);
  }

  function timeSegment(time) {
    const minutes = timeMinutes(time);
    if (minutes == null) return null;
    if (minutes < 12 * 60) return "morning";
    if (minutes < 17 * 60) return "afternoon";
    return "evening";
  }

  // Oldest first. Within a day: by start time when every match that day has
  // one, then earlier rounds first, then in the order UTR recorded them.
  function sortChronological(matches) {
    const untimedDays = new Set();
    matches.forEach((m) => {
      if (timeMinutes(m.time) == null) untimedDays.add(m.date);
    });
    return matches.slice().sort((a, b) => {
      const byDate = String(a.date || "").localeCompare(String(b.date || ""));
      if (byDate) return byDate;
      if (!untimedDays.has(a.date)) {
        const byTime = timeMinutes(a.time) - timeMinutes(b.time);
        if (byTime) return byTime;
      }
      const sizeA = roundSize(a.round) || 1024;
      const sizeB = roundSize(b.round) || 1024;
      if (sizeA !== sizeB) return sizeB - sizeA;
      return (a.resultId || 0) - (b.resultId || 0);
    });
  }

  // UTR lists a doubles team's players in either order; use one name for both.
  function opponentKey(m, type) {
    if (type !== "doubles" || !m.opponent) return m.opponent;
    return m.opponent.split(" / ").sort().join(" / ");
  }

  function pct(wins, losses) {
    const total = wins + losses;
    return total > 0 ? Math.round((wins / total) * 100) : 0;
  }

  // ---------------------------------------------------------------------
  // Main stats generation
  // ---------------------------------------------------------------------

  // opts.ratingsAsOf: when the bundle's ratings were scraped (defaults to
  // now); decides which matches can be compared on current ratings.
  // opts.career: all of the player's matches when `matches` is one window of
  // them, so revenge wins can see losses from before the window.
  function generateStats(matches, type, playerName, opts) {
    type = type || "singles";
    const ratingsAsOf = opts && opts.ratingsAsOf;
    const chrono = sortChronological(matches);

    const stats = {
      type,
      // Activity-history style totals
      record: { wins: 0, losses: 0, walkovers: 0, winPct: 0 },
      matchesPlayed: 0,
      setsRecord: { won: 0, lost: 0 },
      gamesRecord: { won: 0, lost: 0, winPct: 0 },
      decidingSets: { won: 0, lost: 0 }, // decisive-set matches
      straightSets: { won: 0, lost: 0 }, // straight-set matches
      tiebreaks: { won: 0, lost: 0 }, // 7-6 sets (and 4-3 / 8-7 equivalents)
      superTiebreaks: { won: 0, lost: 0 },
      tiebreakerSets: { won: 0, lost: 0 }, // 7-6 sets + super TBs combined
      // Points inside tiebreaks, where UTR recorded them.
      tiebreakPoints: { won: 0, lost: 0 },
      superTiebreakPoints: { won: 0, lost: 0 },

      vsHigherRated: { wins: 0, losses: 0 },
      vsLowerRated: { wins: 0, losses: 0 },
      // How many played matches had a fair rating comparison, and on what
      // basis ("matchTime" | "current" | "mixed" | null).
      ratedMatches: 0,
      ratingBasis: null,
      bagels: { given: 0, received: 0 },
      breadsticks: { given: 0, received: 0 },
      doubleBagels: { given: 0, received: 0 },
      gamesDifferential: { wonWithFewer: 0, lostWithMore: 0 },

      longestWinStreak: 0,
      longestLossStreak: 0,
      currentStreak: { type: null, count: 0 },
      form: [], // last 10 played matches, oldest -> newest, "W"/"L"

      firstSet: {
        afterWinning: { wins: 0, losses: 0 },
        afterLosing: { wins: 0, losses: 0 },
      },
      comebacks: { won: 0, lost: 0 },
      revengeWins: [],
      timeOfDay: {
        morning: { wins: 0, losses: 0 },
        afternoon: { wins: 0, losses: 0 },
        evening: { wins: 0, losses: 0 },
      },

      opponents: {},
      partners: {},
      teams: {},
      setScoreCounts: {},

      matches: [],
      nemesis: null,
      dominatedOpponent: null,
      closestRival: null,
      mostFrequentPartner: null,
      bestWin: null,
      worstLoss: null,
    };

    let currentWinStreak = 0;
    let currentLossStreak = 0;
    const formSeq = [];
    // Result of the latest meeting with each opponent, seeded with those
    // from before the window.
    const lastMeetingWon = new Map();
    if (opts && opts.career) {
      const inWindow = new Set(matches);
      for (const m of sortChronological(opts.career)) {
        if (inWindow.has(m)) break;
        if (m.isWalkover || (m.won !== true && m.won !== false)) continue;
        lastMeetingWon.set(opponentKey(m, type), m.won);
      }
    }

    chrono.forEach((m) => {
      if (m.isWalkover) {
        stats.record.walkovers++;
        return;
      }
      if (m.won !== true && m.won !== false) return; // undetermined; exclude

      stats.matchesPlayed++;
      const { my: myUtr, opp: oppUtr, basis } = matchUtrs(m, ratingsAsOf);
      const shown = displayUtrs(m);
      if (basis) {
        stats.ratedMatches++;
        stats.ratingBasis =
          stats.ratingBasis && stats.ratingBasis !== basis ? "mixed" : basis;
      }

      // --- W/L record and streaks (chronological) ---
      if (m.won) {
        stats.record.wins++;
        currentWinStreak++;
        currentLossStreak = 0;
        if (currentWinStreak > stats.longestWinStreak) {
          stats.longestWinStreak = currentWinStreak;
        }
      } else {
        stats.record.losses++;
        currentLossStreak++;
        currentWinStreak = 0;
        if (currentLossStreak > stats.longestLossStreak) {
          stats.longestLossStreak = currentLossStreak;
        }
      }
      formSeq.push(m.won ? "W" : "L");

      // --- vs higher/lower rated (skip when either rating is unknown) ---
      if (myUtr != null && oppUtr != null && myUtr > 0 && oppUtr > 0) {
        if (oppUtr > myUtr) {
          if (m.won) stats.vsHigherRated.wins++;
          else stats.vsHigherRated.losses++;
        } else if (oppUtr < myUtr) {
          if (m.won) stats.vsLowerRated.wins++;
          else stats.vsLowerRated.losses++;
        }
        // exact ties count in neither bucket
      }

      // --- revenge wins: beat an opponent who won the previous meeting ---
      const oppKey = opponentKey(m, type);
      if (oppKey) {
        if (m.won && lastMeetingWon.get(oppKey) === false) {
          stats.revengeWins.push({ opponent: oppKey, date: m.date });
        }
        lastMeetingWon.set(oppKey, m.won);
      }

      // --- time of day ---
      const seg = timeSegment(m.time);
      if (seg) {
        if (m.won) stats.timeOfDay[seg].wins++;
        else stats.timeOfDay[seg].losses++;
      }

      // --- opponent / team / partner tracking ---
      function ensure(map, key, extra) {
        if (!map[key]) {
          map[key] = Object.assign(
            {
              played: 0, wins: 0, losses: 0,
              gamesWon: 0, gamesLost: 0, setsWon: 0, setsLost: 0,
            },
            extra || {},
          );
        }
        return map[key];
      }

      let oppEntry = null;
      let partnerEntry = null;
      if (type === "doubles") {
        if (m.opponent) {
          oppEntry = ensure(stats.teams, oppKey, {});
        }
        if (m.partner) {
          partnerEntry = ensure(stats.partners, m.partner, {});
        }
      } else if (m.opponent) {
        oppEntry = ensure(stats.opponents, m.opponent, {
          utr: shown.opp,
          id: m.opponentId,
        });
        // Refreshes only update recent matches, so the latest has the
        // opponent's current rating.
        if (shown.opp != null) oppEntry.utr = shown.opp;
      }
      [oppEntry, partnerEntry].forEach((e) => {
        if (!e) return;
        e.played++;
        if (m.won) e.wins++;
        else e.losses++;
      });

      // --- set-by-set analysis ---
      let setsWon = 0;
      let setsLost = 0;
      let gamesWon = 0;
      let gamesLost = 0;
      let hadSuperTb = false;

      (m.sets || []).forEach((set) => {
        const pair = parseSetPair(set);

        // Super tiebreak (either "10-6"-style scores or the placeholder)
        if (isSuperTbSet(set, m)) {
          hadSuperTb = true;
          let won;
          if (pair) won = pair[0] > pair[1];
          else won = m.won; // placeholder: the STB decided the match
          if (won) {
            stats.superTiebreaks.won++;
            stats.tiebreakerSets.won++;
            setsWon++;
          } else {
            stats.superTiebreaks.lost++;
            stats.tiebreakerSets.lost++;
            setsLost++;
          }
          return; // games not counted for super TBs
        }
        if (!pair) return;
        const [myGames, oppGames] = pair;

        if (isTiebreakSet(pair, m)) {
          if (myGames > oppGames) {
            stats.tiebreaks.won++;
            stats.tiebreakerSets.won++;
          } else {
            stats.tiebreaks.lost++;
            stats.tiebreakerSets.lost++;
          }
        }

        gamesWon += myGames;
        gamesLost += oppGames;
        if (myGames > oppGames) setsWon++;
        else if (oppGames > myGames) setsLost++;

        if (myGames === 6 && oppGames === 0) stats.bagels.given++;
        else if (myGames === 0 && oppGames === 6) stats.bagels.received++;
        else if (myGames === 6 && oppGames === 1) stats.breadsticks.given++;
        else if (myGames === 1 && oppGames === 6) stats.breadsticks.received++;

        // set score distribution (from my perspective)
        const key = `${myGames}-${oppGames}`;
        stats.setScoreCounts[key] = (stats.setScoreCounts[key] || 0) + 1;
      });

      // Tiebreak points (my perspective): "7-5" per 7-6 set, "10-6" per STB.
      (m.tiebreakScores || []).forEach((tb) => {
        const pts = parseSetPair(tb);
        if (!pts) return;
        stats.tiebreakPoints.won += pts[0];
        stats.tiebreakPoints.lost += pts[1];
      });
      const stbPts = /^\d+-\d+$/.test(m.superTiebreak || "")
        ? parseSetPair(m.superTiebreak)
        : null;
      if (stbPts) {
        stats.superTiebreakPoints.won += stbPts[0];
        stats.superTiebreakPoints.lost += stbPts[1];
      }

      stats.setsRecord.won += setsWon;
      stats.setsRecord.lost += setsLost;
      stats.gamesRecord.won += gamesWon;
      stats.gamesRecord.lost += gamesLost;

      // Double bagel: won (or lost) 6-0 6-0
      const cleanPairs = (m.sets || []).map(parseSetPair).filter(Boolean);
      if (cleanPairs.length === 2) {
        if (cleanPairs.every(([a, b]) => a === 6 && b === 0)) {
          stats.doubleBagels.given++;
        } else if (cleanPairs.every(([a, b]) => a === 0 && b === 6)) {
          stats.doubleBagels.received++;
        }
      }

      if (m.won && gamesWon < gamesLost) stats.gamesDifferential.wonWithFewer++;
      else if (!m.won && gamesWon > gamesLost) {
        stats.gamesDifferential.lostWithMore++;
      }

      // Decisive-set match: both sides took a set, or it went to a super TB
      const wentToDecider = (setsWon >= 1 && setsLost >= 1) || hadSuperTb;
      if (wentToDecider && !m.isRetirement) {
        if (m.won) stats.decidingSets.won++;
        else stats.decidingSets.lost++;
      }
      // Straight-set match: completed, 2+ sets, winner dropped none
      if (!wentToDecider && !m.isRetirement && cleanPairs.length >= 2) {
        if (m.won && setsLost === 0) stats.straightSets.won++;
        else if (!m.won && setsWon === 0) stats.straightSets.lost++;
      }

      // --- first set -> result ---
      if ((m.sets || []).length >= 2) {
        const first = parseSetPair(m.sets[0]);
        if (first && first[0] !== first[1]) {
          const wonFirst = first[0] > first[1];
          const bucket = wonFirst
            ? stats.firstSet.afterWinning
            : stats.firstSet.afterLosing;
          if (m.won) bucket.wins++;
          else bucket.losses++;
          if (m.won && !wonFirst) stats.comebacks.won++;
          if (!m.won && wonFirst) stats.comebacks.lost++;
        }
      }

      [oppEntry, partnerEntry].forEach((e) => {
        if (!e) return;
        e.gamesWon += gamesWon;
        e.gamesLost += gamesLost;
        e.setsWon += setsWon;
        e.setsLost += setsLost;
      });

      // --- cleaned match entry for the frontend match log ---
      stats.matches.push({
        date: m.date,
        time: m.time || null,
        opponent: m.opponent || "Unknown",
        partner: type === "doubles" ? m.partner || null : null,
        opponentId: m.opponentId,
        opponentUtr: shown.opp,
        myUtr: shown.my,
        // Opponent minus me on the comparison basis; null when not comparable.
        utrGap: basis ? oppUtr - myUtr : null,
        ratingBasis: basis,
        myUtrBefore: m.myUtrBefore,
        myUtrAfter: m.myUtrAfter,
        myUtrDelta: m.myUtrDelta,
        opponentUtrBefore: m.opponentUtrBefore,
        opponentUtrAfter: m.opponentUtrAfter,
        won: m.won,
        isWalkover: false,
        sets: m.sets || [],
        tiebreakScores: m.tiebreakScores || [],
        score: scoreLine(m),
        eventName: m.eventName || null,
      });
    });

    stats.record.winPct = pct(stats.record.wins, stats.record.losses);
    stats.gamesRecord.winPct = pct(stats.gamesRecord.won, stats.gamesRecord.lost);
    stats.form = formSeq.slice(-10);
    if (formSeq.length > 0) {
      const last = formSeq[formSeq.length - 1];
      let count = 0;
      for (let i = formSeq.length - 1; i >= 0 && formSeq[i] === last; i--) count++;
      stats.currentStreak = { type: last, count };
    }

    // --- most common set / match scores ---
    const scoreEntries = Object.entries(stats.setScoreCounts).sort(
      (a, b) => b[1] - a[1],
    );
    stats.mostCommonSetScore = scoreEntries.length
      ? { score: scoreEntries[0][0], count: scoreEntries[0][1] }
      : null;

    // --- callouts over opponents (singles) or teams (doubles) ---
    const rosterMap = type === "doubles" ? stats.teams : stats.opponents;
    const roster = Object.entries(rosterMap).map(([name, data]) =>
      Object.assign({ name, gameDiff: data.gamesWon - data.gamesLost }, data),
    );

    const nemesisCandidates = roster.filter((o) => o.losses >= 1 && o.played >= 2);
    if (nemesisCandidates.length > 0) {
      nemesisCandidates.sort((a, b) => {
        const aNet = a.losses - a.wins;
        const bNet = b.losses - b.wins;
        if (aNet !== bNet) return bNet - aNet;
        if (a.gameDiff !== b.gameDiff) return a.gameDiff - b.gameDiff;
        return b.played - a.played;
      });
      const nem = nemesisCandidates[0];
      stats.nemesis = {
        name: nem.name,
        record: `${nem.wins}-${nem.losses}`,
        gamesRecord: `${nem.gamesWon}-${nem.gamesLost}`,
        utr: nem.utr,
      };
    }

    const dominatedCandidates = roster.filter((o) => o.wins >= 1 && o.played >= 2);
    if (dominatedCandidates.length > 0) {
      dominatedCandidates.sort((a, b) => {
        const aNet = a.wins - a.losses;
        const bNet = b.wins - b.losses;
        if (aNet !== bNet) return bNet - aNet;
        if (a.gameDiff !== b.gameDiff) return b.gameDiff - a.gameDiff;
        return b.played - a.played;
      });
      const dom = dominatedCandidates[0];
      stats.dominatedOpponent = {
        name: dom.name,
        record: `${dom.wins}-${dom.losses}`,
        gamesRecord: `${dom.gamesWon}-${dom.gamesLost}`,
        utr: dom.utr,
      };
    }

    const rivalCandidates = roster.filter((o) => o.played >= 2);
    if (rivalCandidates.length > 0) {
      rivalCandidates.sort((a, b) => {
        const aTotal = a.gamesWon + a.gamesLost;
        const bTotal = b.gamesWon + b.gamesLost;
        const aPct = aTotal > 0 ? Math.abs((a.gameDiff / aTotal) * 100) : 999;
        const bPct = bTotal > 0 ? Math.abs((b.gameDiff / bTotal) * 100) : 999;
        if (aPct !== bPct) return aPct - bPct;
        const aDiff = Math.abs(a.wins - a.losses);
        const bDiff = Math.abs(b.wins - b.losses);
        if (aDiff !== bDiff) return aDiff - bDiff;
        return b.played - a.played;
      });
      const rival = rivalCandidates[0];
      stats.closestRival = {
        name: rival.name,
        record: `${rival.wins}-${rival.losses}`,
        gamesRecord: `${rival.gamesWon}-${rival.gamesLost}`,
        gameDiff: rival.gameDiff > 0 ? `+${rival.gameDiff}` : `${rival.gameDiff}`,
        utr: rival.utr,
      };
    }

    roster.sort((a, b) => b.played - a.played);
    stats.frequentOpponents = roster.slice(0, 5).map((o) => ({
      name: o.name,
      id: o.id,
      played: o.played,
      record: `${o.wins}-${o.losses}`,
      gamesRecord: `${o.gamesWon}-${o.gamesLost}`,
      utr: o.utr,
    }));

    if (type === "doubles") {
      const partnerList = Object.entries(stats.partners).map(([name, data]) =>
        Object.assign({ name }, data),
      );
      partnerList.sort((a, b) => b.played - a.played);
      stats.partnerRecords = partnerList.slice(0, 5).map((p) => ({
        name: p.name,
        played: p.played,
        record: `${p.wins}-${p.losses}`,
        gamesRecord: `${p.gamesWon}-${p.gamesLost}`,
        winPct: pct(p.wins, p.losses),
      }));
      if (partnerList.length > 0) {
        const mf = partnerList[0];
        stats.mostFrequentPartner = {
          name: mf.name,
          played: mf.played,
          record: `${mf.wins}-${mf.losses}`,
          gamesRecord: `${mf.gamesWon}-${mf.gamesLost}`,
        };
        // Best chemistry: highest win % with >= 2 matches together
        const chem = partnerList
          .filter((p) => p.played >= 2)
          .sort((a, b) => pct(b.wins, b.losses) - pct(a.wins, a.losses))[0];
        if (chem) {
          stats.bestPartner = {
            name: chem.name,
            played: chem.played,
            record: `${chem.wins}-${chem.losses}`,
            winPct: pct(chem.wins, chem.losses),
          };
        }
      }
    }

    // --- best win / worst loss by rating difference ---
    chrono.forEach((m) => {
      if (m.isWalkover || (m.won !== true && m.won !== false)) return;
      const { my, opp, basis } = matchUtrs(m, ratingsAsOf);
      if (my == null || opp == null || my <= 0 || opp <= 0) return;
      const utrDiff = opp - my;
      const entry = {
        opponent: m.opponent,
        opponentUtr: opp,
        myUtr: my,
        utrDiff,
        ratingBasis: basis,
        score: scoreLine(m),
        date: m.date,
        partner: type === "doubles" ? m.partner || null : undefined,
      };
      if (m.won) {
        if (!stats.bestWin || utrDiff > stats.bestWin.utrDiff) stats.bestWin = entry;
      } else if (!stats.worstLoss || utrDiff < stats.worstLoss.utrDiff) {
        stats.worstLoss = entry;
      }
    });

    // --- monthly breakdown (min 3 matches for best/worst callouts) ---
    const monthly = {};
    stats.matches.forEach((m) => {
      if (!m.date || !/^\d{4}-\d{2}/.test(m.date)) return;
      const key = m.date.substring(0, 7); // YYYY-MM
      if (!monthly[key]) {
        const monthIdx = parseInt(m.date.substring(5, 7), 10) - 1;
        monthly[key] = {
          key,
          month: MONTH_NAMES[monthIdx],
          year: m.date.substring(0, 4),
          wins: 0,
          losses: 0,
        };
      }
      if (m.won) monthly[key].wins++;
      else monthly[key].losses++;
    });
    const monthlyData = Object.values(monthly)
      .map((mo) =>
        Object.assign(mo, {
          total: mo.wins + mo.losses,
          winPct: pct(mo.wins, mo.losses),
        }),
      )
      .sort((a, b) => a.key.localeCompare(b.key));
    stats.monthlyBreakdown = monthlyData;

    const eligible = monthlyData.filter((mo) => mo.total >= 3);
    const pool = eligible.length > 0 ? eligible : monthlyData;
    stats.bestMonth = pool.length
      ? pool.reduce((a, b) => (b.winPct > a.winPct ? b : a))
      : null;
    stats.worstMonth = pool.length
      ? pool.reduce((a, b) => (b.winPct < a.winPct ? b : a))
      : null;
    stats.busiestMonth = monthlyData.length
      ? monthlyData.reduce((a, b) => (b.total > a.total ? b : a))
      : null;

    // --- quality wins (upsets) ---
    stats.qualityWins = stats.matches
      .filter((m) => m.won && m.utrGap > 0)
      .sort((a, b) => b.utrGap - a.utrGap)
      .slice(0, 3)
      .map((m) => ({
        player: m.opponent,
        utrDiff: m.utrGap.toFixed(2),
        ratingBasis: m.ratingBasis,
        date: m.date,
        score: m.score,
      }));

    return stats;
  }

  // The last `count` calendar months up to `now`, oldest first, from a
  // monthlyBreakdown. Months without matches are included as empty.
  function recentMonths(breakdown, now, count) {
    const end = now ? new Date(now) : new Date();
    const byKey = new Map((breakdown || []).map((mo) => [mo.key, mo]));
    const out = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(end.getFullYear(), end.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      out.push(byKey.get(key) || {
        key, month: MONTH_NAMES[d.getMonth()], year: String(d.getFullYear()),
        wins: 0, losses: 0, total: 0, winPct: 0,
      });
    }
    return out;
  }

  // ---------------------------------------------------------------------
  // Rating history stats
  // ---------------------------------------------------------------------

  function ratingStats(history, window, now) {
    const inWindow = filterHistory(history || [], window, now).sort((a, b) =>
      a.date.localeCompare(b.date),
    );
    if (inWindow.length === 0) {
      return { start: null, end: null, peak: null, min: null, change: null, biggestJump: null };
    }
    let peak = inWindow[0];
    let min = inWindow[0];
    let biggestJump = null;
    for (let i = 0; i < inWindow.length; i++) {
      const h = inWindow[i];
      if (h.rating > peak.rating) peak = h;
      if (h.rating < min.rating) min = h;
      if (i > 0) {
        const delta = h.rating - inWindow[i - 1].rating;
        if (!biggestJump || delta > biggestJump.delta) {
          biggestJump = { delta, from: inWindow[i - 1], to: h };
        }
      }
    }
    return {
      start: inWindow[0],
      end: inWindow[inWindow.length - 1],
      peak: { rating: peak.rating, date: peak.date },
      min: { rating: min.rating, date: min.date },
      change: +(inWindow[inWindow.length - 1].rating - inWindow[0].rating).toFixed(2),
      biggestJump: biggestJump
        ? { delta: +biggestJump.delta.toFixed(2), date: biggestJump.to.date }
        : null,
    };
  }

  // Per-year season summaries for the Trends tab.
  function seasonSummaries(matches, history, type, playerName, opts) {
    const years = new Set();
    matches.forEach((m) => {
      if (m.date && /^\d{4}/.test(m.date)) years.add(m.date.substring(0, 4));
    });
    return Array.from(years)
      .sort()
      .map((y) => {
        const year = parseInt(y, 10);
        const s = generateStats(
          filterMatches(matches, { year }),
          type,
          playerName,
          opts,
        );
        const r = ratingStats(history, { year });
        return {
          year,
          wins: s.record.wins,
          losses: s.record.losses,
          winPct: s.record.winPct,
          matches: s.matchesPlayed,
          peakUtr: r.peak,
          endUtr: r.end ? r.end.rating : null,
          utrChange: r.change,
        };
      });
  }

  // ---------------------------------------------------------------------
  // Tournaments
  // ---------------------------------------------------------------------

  // Players left in a round: Finals 2, Semifinals 4, Quarterfinals 8,
  // "Round of 32" 32. Unsized names ("Round 1", "Qualifier") -> null.
  function roundSize(name) {
    const n = String(name || "").trim().toLowerCase();
    if (/^finals?$/.test(n)) return 2;
    if (/^semi/.test(n)) return 4;
    if (/^quarter/.test(n)) return 8;
    const m = n.match(/^round of (\d+)$/);
    return m ? parseInt(m[1], 10) : null;
  }

  const ROUND_LABELS = { 2: "Finalist", 4: "Semifinalist", 8: "Quarterfinalist" };

  // Summarize one draw's matches (chronological): record and how far I got.
  // Winning my deepest recorded match means I reached the next round.
  function summarizeRun(matches) {
    let deepest = matches[matches.length - 1];
    matches.forEach((m) => {
      const s = roundSize(m.round);
      const d = roundSize(deepest.round);
      if (s != null && (d == null || s < d || (s === d && m.date >= deepest.date))) {
        deepest = m;
      }
    });
    const size = roundSize(deepest.round);
    const reached = size != null && deepest.won && size > 2 ? size / 2 : size;
    const champion = size === 2 && deepest.won === true;
    return {
      wins: matches.filter((m) => m.won === true).length,
      losses: matches.filter((m) => m.won === false).length,
      champion,
      finalist: size === 2,
      label: champion
        ? "Champion"
        : reached == null
          ? deepest.round
          : ROUND_LABELS[reached] || `Round of ${reached}`,
    };
  }

  // Tournament runs — matches played in a draw round — grouped by event,
  // newest first. UTR doesn't label consolation draws (they share the main
  // draw's name), so the draw holding my first match of the event is taken
  // as the main draw and any later draw as a back draw. Matches without a
  // drawId (older bundles) count as one draw per event.
  function tournaments(matches) {
    const events = new Map();
    sortChronological(matches).forEach((m) => {
      if (!m.round || m.isWalkover || (m.won !== true && m.won !== false)) return;
      const key = m.eventId != null
        ? `e${m.eventId}`
        : `${String(m.date || "").slice(0, 4)}|${m.eventName}`;
      if (!events.has(key)) {
        events.set(key, { name: m.eventName || "Tournament", date: m.date, draws: new Map() });
      }
      const ev = events.get(key);
      const drawKey = m.drawId || "_";
      if (!ev.draws.has(drawKey)) ev.draws.set(drawKey, []);
      ev.draws.get(drawKey).push(m);
    });

    const firstOf = (draw) => draw[0];
    return Array.from(events.values())
      .map((ev) => {
        // Main draw: earliest first match; same day -> the bigger first round.
        const draws = Array.from(ev.draws.values()).sort((a, b) => {
          const byDate = String(firstOf(a).date).localeCompare(String(firstOf(b).date));
          if (byDate) return byDate;
          const sa = Math.max(...a.map((m) => roundSize(m.round) || 0));
          const sb = Math.max(...b.map((m) => roundSize(m.round) || 0));
          return sb - sa;
        });
        const runs = draws.map(summarizeRun);
        return {
          name: ev.name,
          date: ev.date,
          main: runs[0],
          backDraws: runs.slice(1),
          wins: runs.reduce((n, r) => n + r.wins, 0),
          losses: runs.reduce((n, r) => n + r.losses, 0),
        };
      })
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  }

  // Distinct opponents faced in `year`, and how many I'd never played before
  // that year. Doubles counts individual players rather than teams.
  function opponentsMet(matches, year) {
    const keysOf = (m) => {
      if (m.opponentIds && m.opponentIds.length) return m.opponentIds.map(String);
      if (m.opponentId) return [String(m.opponentId)];
      return String(m.opponent || "").split(" / ").filter(Boolean);
    };
    const before = new Set();
    const during = new Set();
    (matches || []).forEach((m) => {
      if (m.isWalkover || !/^\d{4}/.test(m.date || "")) return;
      const y = parseInt(m.date.substring(0, 4), 10);
      const target = y < year ? before : y === year ? during : null;
      if (target) keysOf(m).forEach((k) => target.add(k));
    });
    let fresh = 0;
    during.forEach((k) => {
      if (!before.has(k)) fresh++;
    });
    return { unique: during.size, new: fresh };
  }

  // ---------------------------------------------------------------------
  // Head-to-head
  // ---------------------------------------------------------------------

  // "6-3" -> "3-6", "1-0(6)" -> "0-1(6)"; anything else is left alone.
  function flipSet(set) {
    const m = String(set).match(/^(\d+)-(\d+)(.*)$/);
    return m ? `${m[2]}-${m[1]}${m[3]}` : set;
  }

  // Re-express a match from the opponent's point of view.
  function flipMatch(m) {
    const f = Object.assign({}, m, {
      won: m.won === true ? false : m.won === false ? true : m.won,
      sets: (m.sets || []).map(flipSet),
      tiebreakScores: (m.tiebreakScores || []).map(flipSet),
      myUtr: m.opponentUtr,
      opponentUtr: m.myUtr,
      myUtrBefore: m.opponentUtrBefore,
      opponentUtrBefore: m.myUtrBefore,
      myUtrAfter: m.opponentUtrAfter,
      opponentUtrAfter: m.myUtrAfter,
      myUtrDelta: null,
    });
    if (m.superTiebreak) f.superTiebreak = flipSet(m.superTiebreak);
    if (m.myTeamUtrs || m.oppTeamUtrs) {
      f.myTeamUtrs = m.oppTeamUtrs;
      f.oppTeamUtrs = m.myTeamUtrs;
    }
    return f;
  }

  function facedPlayer(m, id) {
    return m.opponentId === id || (m.opponentIds || []).includes(id);
  }

  // Every match player A and player B played against each other, from A's
  // point of view, oldest first. Each bundle is a separate scrape and either
  // can miss results, so both sides are merged (deduped by resultId).
  // opts: { nameA, nameB } fill in opponent names for matches only B has.
  function headToHeadMatches(matchesA, matchesB, idA, idB, opts) {
    opts = opts || {};
    idA = String(idA);
    idB = String(idB);
    const byKey = new Map();
    const keyOf = (m) => m.resultId != null
      ? `r${m.resultId}`
      : `${m.date}|${(m.sets || []).join(" ")}`;

    (matchesA || []).forEach((m) => {
      if (facedPlayer(m, idB)) byKey.set(keyOf(m), m);
    });
    (matchesB || []).forEach((m) => {
      if (!facedPlayer(m, idA)) return;
      const flipped = flipMatch(m);
      const k = keyOf(flipped);
      if (byKey.has(k)) return;
      if (m.type !== "doubles") {
        flipped.opponent = opts.nameB || null;
        flipped.opponentId = idB;
      } else {
        // B's bundle names B's partner and A's team; A's partner is unknown.
        flipped.opponent = [opts.nameB, m.partner].filter(Boolean).join(" / ");
        flipped.opponentIds = [idB];
        flipped.partner = null;
      }
      byKey.set(k, flipped);
    });
    return sortChronological(Array.from(byKey.values()));
  }

  return {
    WINDOWS: ["all", "12mo", "ytd", "6mo", "3mo", "1mo"],
    headToHeadMatches,
    tournaments,
    opponentsMet,
    windowRange,
    filterMatches,
    filterHistory,
    generateStats,
    recentMonths,
    ratingStats,
    seasonSummaries,
  };
});
