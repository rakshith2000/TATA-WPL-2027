/* ==========================================================================
   WPL 2027 · Match centre — Scorecard panel
   Awards and top performers once the match is settled, then the full card for
   each innings: batting, extras, total, bowling and the fall of wickets.
   Shared helpers come from window.MX (js/match.js).
   ========================================================================== */

function parseOvers(oversStr) {
    /* "3.2" -> 20 balls, so part-overs sort correctly */
    const [whole, part] = String(oversStr).split('.').map(Number);
    return (whole || 0) * 6 + (isNaN(part) ? 0 : part);
}

/* Top performers come from the match proper only. A super over is scored
   separately in the record books, and three balls at the death would otherwise
   list the same player twice — once for the innings, once for the decider. */
function mainInnings(innings) {
    return innings.slice(0, 2);
}

function getTopBatters(innings) {
    const all = mainInnings(innings).reduce((list, i) => list.concat(i.batting || []), []);
    return all.slice().sort((a, b) => {
        if (Number(a.runs) !== Number(b.runs)) return Number(b.runs) - Number(a.runs);
        return Number(a.balls) - Number(b.balls);   /* fewer balls for the same runs */
    });
}

function getTopBowlers(innings) {
    const all = mainInnings(innings).reduce((list, i) => list.concat(i.bowling || []), []);
    return all.slice().sort((a, b) => {
        if (Number(a.wickets) !== Number(b.wickets)) return Number(b.wickets) - Number(a.wickets);
        if (Number(a.runs) !== Number(b.runs)) return Number(a.runs) - Number(b.runs);
        return parseOvers(a.overs) - parseOvers(b.overs);
    });
}

function renderTabScorecard(data) {
    const MX = window.MX;
    const esc = MX.esc;
    const dt3 = data.dt3 || {};
    const fn = data.fn || {};
    const clr2 = data.clr2 || {};
    /* every innings the feed carries, super overs included */
    const panes = MX.inningsPanes(data);
    const innings = panes.map(p => p.inn);
    const info = String(dt3.info || '');
    const settled = /\b(won|tied)\b/i.test(info);

    let html = '';

    /* --- awards ----------------------------------------------------------- */
    if (settled) {
        html += MX.awardCard(dt3.player_of_match, 'Player of the match', 'military_tech', fn, clr2, true);
        html += MX.awardCard(dt3.player_of_series, 'Player of the series', 'workspace_premium', fn, clr2, false);
    }

    /* --- top performers --------------------------------------------------- */
    if (settled && innings.length) {
        const bats = getTopBatters(innings).slice(0, 2);
        const bowls = getTopBowlers(innings).slice(0, 2);

        const batRows = bats.map(b => topRow(MX, b,
            esc(b.runs) + (b.out_str === 'Not out' ? '*' : ''), '(' + esc(b.balls) + ')')).join('');
        const bowlRows = bowls.map(b => topRow(MX, b,
            esc(b.wickets) + '/' + esc(b.runs), '(' + esc(b.overs) + ')')).join('');

        html += '<div class="mx-card">' +
                  '<div class="mx-card__head"><span class="material-icons-round">star</span>Top performers</div>' +
                  '<div class="mx-top">' +
                    '<div class="mx-top__col"><div class="mx-top__head">Batters</div>' + batRows + '</div>' +
                    '<div class="mx-top__col"><div class="mx-top__head">Bowlers</div>' + bowlRows + '</div>' +
                  '</div>' +
                '</div>';
    }

    /* --- one pane per innings --------------------------------------------- */
    if (!panes.length) {
        document.getElementById('tab-content').innerHTML = html ||
            '<div class="mx-empty"><span class="material-icons-round">list_alt</span>' +
            '<b>No scorecard yet</b><p>The card fills in as soon as the first innings is under way.</p></div>';
        return;
    }

    const active = MX.activePane(panes);
    let tabs = '';
    let bodies = '';

    panes.forEach(p => {
        const on = p === active;
        tabs += MX.subtab(p, on, clr2);
        bodies += '<div class="mx-pane" data-inn="' + esc(p.key) + '"' + (on ? '' : ' hidden') + '>' +
                    inningsCard(p, dt3, MX, clr2) +
                  '</div>';
    });

    html += '<div class="mx-subtabs" role="tablist" aria-label="Innings">' + tabs + '</div>' + bodies;

    const root = document.getElementById('tab-content');
    root.innerHTML = html;
    MX.wireSubtabs(root);
}

/* ------------------------------------------------------------------ pieces */

function computePartnerships(pane, MX) {
    const inn = pane.src && pane.src.inning;
    if (!inn || !Array.isArray(inn.overs)) return [];

    const balls = [];
    inn.overs.slice().sort((a, b) => (a.overNumber || 0) - (b.overNumber || 0)).forEach(over => {
        (over.balls || []).slice().sort((a, b) => (a.ballNumber || 0) - (b.ballNumber || 0)).forEach(ball => {
            balls.push({ over: over.overNumber, ...ball });
        });
    });
    if (!balls.length) return [];

    const names = {};
    balls.forEach(ball => {
        const comments = ball.comments || [];
        comments.forEach(comment => {
            const message = String(comment.message || '');
            const match = message.match(/(?:^|\. )[^.!]*? to ([A-Z][^.]+?)\./);
            if (match && ball.battingPlayerId != null) names[String(ball.battingPlayerId)] = match[1].trim();
        });
    });

    const partnershipMap = new Map();
    (pane.inn && pane.inn.batting || []).forEach((batter, index) => {
        if (batter.name) partnershipMap.set('batting-' + index, batter.name);
    });

    function nameFor(id) {
        if (id == null) return 'Batter';
        if (names[String(id)]) return names[String(id)];
        const batter = (pane.inn && pane.inn.batting || []).find(b => String(b.player_id || b.playerId) === String(id));
        return batter ? batter.name : 'Batter';
    }

    const partnerships = [];
    let leftId = null;
    let rightId = null;
    let current = null;

    balls.forEach(ball => {
        if (!current) {
            leftId = ball.battingPlayerId != null ? String(ball.battingPlayerId) : String(ball.battingPlayerId || '1');
            rightId = ball.nonStrikeBattingPlayerId != null ? String(ball.nonStrikeBattingPlayerId) : leftId;
            if (ball.battingPlayerId != null && ball.nonStrikeBattingPlayerId != null && leftId !== rightId) {
                current = {
                    leftId: leftId,
                    rightId: rightId,
                    leftName: nameFor(leftId),
                    rightName: nameFor(rightId),
                    leftRuns: 0,
                    rightRuns: 0,
                    leftBalls: 0,
                    rightBalls: 0,
                    runs: 0,
                    balls: 0,
                    wicket: false
                };
            }
        }

        if (!current) return;

        const strikerId = ball.battingPlayerId != null ? String(ball.battingPlayerId) : null;
        if (strikerId) {
            if (strikerId === current.leftId) {
                current.leftRuns += Number(ball.runsScored || 0);
                current.leftBalls += ball.isWide || ball.isNoBall ? 0 : 1;
            } else if (strikerId === current.rightId) {
                current.rightRuns += Number(ball.runsScored || 0);
                current.rightBalls += ball.isWide || ball.isNoBall ? 0 : 1;
            }
        }

        current.runs += Number(ball.runsConceded || ball.teamRuns || 0);
        current.balls += ball.isWide || ball.isNoBall ? 0 : 1;

        if (ball.isWicket) {
            current.wicket = true;
            partnerships.push(current);
            current = null;
        }
    });

    if (current) partnerships.push(current);
    return partnerships;
}

function partnershipRow(partnership, number, maxRuns, esc) {
    const leftWidth = maxRuns ? partnership.leftRuns / maxRuns * 50 : 0;
    const rightWidth = maxRuns ? partnership.rightRuns / maxRuns * 50 : 0;
    const leftName = esc(partnership.leftName);
    const rightName = esc(partnership.rightName);

    return '<div class="mx-partnership">' +
             '<div class="mx-partnership__batter mx-partnership__batter--left">' +
               '<b>' + leftName + '</b><span>' + partnership.leftRuns + ' (' + partnership.leftBalls + ')</span>' +
             '</div>' +
             '<div class="mx-partnership__middle">' +
               '<div class="mx-partnership__score"><b>' + partnership.runs + '</b><span>(' + partnership.balls + ')</span></div>' +
               '<div class="mx-partnership__track" aria-label="' + partnership.runs + ' run, ' + partnership.balls + ' ball partnership">' +
                 '<i class="mx-partnership__side mx-partnership__side--left" style="width:' + leftWidth + '%"></i>' +
                 '<i class="mx-partnership__side mx-partnership__side--right" style="width:' + rightWidth + '%"></i>' +
               '</div>' +
             '</div>' +
             '<div class="mx-partnership__batter mx-partnership__batter--right">' +
               '<b>' + rightName + '</b><span>' + partnership.rightRuns + ' (' + partnership.rightBalls + ')</span>' +
             '</div>' +
           '</div>';
}

function topRow(MX, player, figure, sub) {
    const team = player.team || 'NA';
    return '<a class="mx-top__row' + (team === 'NA' ? ' is-off' : '') + '" href="' +
             MX.playerHref(team, player.name) + '">' +
             MX.playerPic(team, player.name, 'mx-top__pic', false) +
             '<span class="mx-top__id">' +
               '<span class="mx-top__name">' + MX.esc(player.name) + '</span>' +
               '<span class="mx-top__fig">' + figure + ' <span>' + sub + '</span></span>' +
             '</span>' +
           '</a>';
}

function inningsCard(pane, dt3, MX, clr2) {
    const esc = MX.esc;
    const i = pane.inn;

    /* --- batting ---------------------------------------------------------- */
    let batRows = '';
    (i.batting || []).forEach(b => {
        const notOut = b.out_str === 'Not out';
        batRows += '<tr>' +
                     '<td>' + MX.playerLink(b, '') +
                       (b.is_captain ? '<span class="mx-plr__badge">(C)</span>' : '') +
                       '<span class="mx-out' + (notOut ? ' mx-out--not' : '') + '">' + esc(b.out_str) + '</span>' +
                     '</td>' +
                     '<td><b>' + esc(b.runs) + '</b></td><td>' + esc(b.balls) + '</td>' +
                     '<td>' + esc(b.fours) + '</td><td>' + esc(b.sixes) + '</td>' +
                     '<td>' + esc(b.strike_rate) + '</td>' +
                   '</tr>';
    });

    /* --- yet to bat / did not bat -----------------------------------------
       Skipped for a super over: three batters are all the rules allow, so the
       feed lists the whole rest of the XI as not having batted, which says
       nothing and buries the three lines that matter. */
    let rest = '';
    const notBatted = pane.so ? [] : (i.not_batted || []);
    if (notBatted.length) {
        const label = dt3.match_status === 'post' ? "Didn't bat"
                    : (pane.live ? 'Yet to bat' : "Didn't bat");
        rest = '<div class="mx-inn__yet"><b>' + label + '</b>' +
                 notBatted.map(nb => {
                     const team = nb.team || 'NA';
                     return '<a class="' + (team === 'NA' ? 'is-off' : '') + '" href="' +
                            MX.playerHref(team, nb.name) + '">' + esc(nb.name) + '</a>';
                 }).join(', ') +
               '</div>';
    }

    /* --- bowling ---------------------------------------------------------- */
    let bowlRows = '';
    (i.bowling || []).forEach(b => {
        bowlRows += '<tr>' +
                      '<td>' + MX.playerLink(b, '') + '</td>' +
                      '<td>' + esc(b.overs) + '</td><td>' + esc(b.maiden_overs) + '</td>' +
                      '<td>' + esc(b.runs) + '</td><td><b>' + esc(b.wickets) + '</b></td>' +
                      '<td>' + esc(b.economy) + '</td><td>' + esc(b.extras) + '</td>' +
                    '</tr>';
    });

    /* --- fall of wickets --------------------------------------------------- */
    let fowRows = '';
    (i.fall_of_wickets || []).forEach((w, n) => {
        fowRows += '<tr>' +
                     '<td>' + MX.playerLink(w, '') + '</td>' +
                     '<td><b>' + esc(w.score) + '</b></td>' +
                     '<td>' + esc(w.over) + '</td>' +
                     '<td>' + (n + 1) + '</td>' +
                   '</tr>';
    });

    const partnerships = computePartnerships(pane, MX);

    let partnershipHtml = '';
    if (partnerships.length) {
        const maxRuns = Math.max.apply(null, partnerships.map(p => p.runs)) || 1;
        partnershipHtml = '<div class="mx-sub">Partnerships</div>' +
            '<div class="mx-partnerships" style="' + MX.tint(pane.abv, clr2, true) + '">' +
            partnerships.map((p, index) => partnershipRow(p, index + 1, maxRuns, esc)).join('') +
            '</div>';
    }

    return '<div class="mx-card">' +
             '<div class="mx-card__head mx-card__head--team" style="' + MX.tint(pane.abv, clr2) + '">' +
               '<span class="material-icons-round">' +
                 (pane.so ? 'bolt' : 'sports_cricket') + '</span>' + esc(pane.label) +
               (pane.live ? '' : '') +
             '</div>' +

             '<div class="mx-tablewrap"><table class="mx-table">' +
               '<thead><tr><th class="mx-col-main">Batter</th><th>R</th><th>B</th>' +
               '<th>4s</th><th>6s</th><th>SR</th></tr></thead>' +
               '<tbody>' + batRows + '</tbody>' +
             '</table></div>' +

             rest +

             '<div class="mx-inn__extras">Extras <b>' + esc(i.extras) + '</b> ' +
               '(b ' + esc(i.bye) + ', lb ' + esc(i.legbye) + ', w ' + esc(i.wide) +
               ', nb ' + esc(i.noball) + ', p ' + esc(i.penalties) + ')</div>' +

             '<div class="mx-inn__total">' +
               '<b>' + esc(i.runs) + '/' + esc(i.wickets) + '</b>' +
               '<span>' + esc(i.overs) + ' overs</span>' +
               '<span class="mx-inn__crr">Run rate <b>' + esc(i.run_rate) + '</b></span>' +
             '</div>' +

             (bowlRows
               ? '<div class="mx-sub">Bowling</div>' +
                 '<div class="mx-tablewrap"><table class="mx-table">' +
                   '<thead><tr><th class="mx-col-main">Bowler</th><th>O</th><th>M</th><th>R</th>' +
                   '<th>W</th><th>ER</th><th>Ext</th></tr></thead>' +
                   '<tbody>' + bowlRows + '</tbody>' +
                 '</table></div>'
               : '') +

             (fowRows
               ? '<div class="mx-sub">Fall of wickets</div>' +
                 '<div class="mx-tablewrap"><table class="mx-table">' +
                   '<thead><tr><th class="mx-col-main">Batter</th><th>Score</th><th>Over</th><th>Wkt</th></tr></thead>' +
                   '<tbody>' + fowRows + '</tbody>' +
                 '</table></div>'
               : '') +

             partnershipHtml +
           '</div>';
}
