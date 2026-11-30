"""Web Push delivery and feed-driven WPL match alerts."""
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import logging
import os
import re
import threading
from urllib.parse import urlsplit

import requests
from pywebpush import WebPushException, webpush

from .. import db
from ..config import full_name, full_name2, short_name, teamID
from ..models import Fixture, MatchNotificationState, PushSubscription
from ..utils.dates import start_DT, tz
from ..utils.formatting import num_suffix
from .feeds import get_innings_data, render_live_URL

logger = logging.getLogger(__name__)

ALERT_TYPES = ('toss', 'starting', 'over', 'wicket', 'innings', 'milestone', 'result')
PUSH_LOCK_KEY = 2026112901
PREMATCH_POLL_SECONDS = 45
LIVE_POLL_SECONDS = 20
PREMATCH_LOOKAHEAD = timedelta(minutes=45)
MATCH_LIFETIME = timedelta(hours=5)
_sqlite_worker_lock = threading.Lock()


def _utcnow():
    return datetime.now(timezone.utc)


def _fixture_start(fixture):
    value = start_DT(fixture.Date, fixture.Time)
    if value.tzinfo is None:
        value = tz.localize(value)
    return value


def _team_label(value, fixture=None):
    if value is None:
        return ''
    try:
        mapped = teamID.get(int(value))
    except (TypeError, ValueError):
        mapped = None
    if mapped:
        return full_name.get(mapped[0], mapped[1])

    text = str(value).strip()
    if text.isdigit():
        return ''
    if text in full_name:
        return full_name[text]
    lowered = text.casefold()
    for code, name in full_name2.items():
        if lowered in (name.casefold(), full_name.get(code, '').casefold()):
            return full_name.get(code, name)
    if fixture:
        for code in (fixture.Team_A, fixture.Team_B):
            names = (code, full_name.get(code, ''), full_name2.get(code, ''))
            if lowered in {name.casefold() for name in names if name}:
                return full_name.get(code, code)
    return text


def _match_title(fixture):
    match_no = str(fixture.Match_No)
    if not match_no.isdigit():
        return match_no
    team_a = _team_short(fixture.Team_A, fixture)
    team_b = _team_short(fixture.Team_B, fixture)
    return f"{team_a} vs {team_b}, {num_suffix(int(match_no))} Match"


def _team_short(value, fixture=None, payload=None):
    if value is None:
        return ''
    try:
        mapped = teamID.get(int(value))
    except (TypeError, ValueError):
        mapped = None
    if mapped:
        return short_name.get(mapped[0], mapped[0])

    text = str(value).strip()
    if text in short_name:
        return short_name[text]
    for code, abbreviation in short_name.items():
        if text.casefold() == abbreviation.casefold():
            return abbreviation
        if text.casefold() in (
                full_name.get(code, '').casefold(),
                full_name2.get(code, '').casefold()):
            return abbreviation

    if payload:
        for side in payload.get('score_strip') or []:
            if not isinstance(side, dict):
                continue
            side_id = side.get('team_id')
            if side_id is not None and str(side_id) == text:
                return str(side.get('short_name') or side.get('name') or text)
            side_names = (
                side.get('name'), side.get('p_name'), side.get('short_name')
            )
            if text.casefold() in {
                    str(name).strip().casefold() for name in side_names if name}:
                return str(side.get('short_name') or text)

    if fixture:
        for code in (fixture.Team_A, fixture.Team_B):
            if text == code:
                return short_name.get(code, code)
    return text


def _score_strip_text(payload):
    for side in payload.get('score_strip') or []:
        if side.get('currently_batting'):
            score = (side.get('score') or '').replace('*', '').strip()
            name = _team_short(
                side.get('team_id') or side.get('name') or side.get('short_name'),
                payload=payload,
            )
            overs = _score_overs(side)
            if score and overs and '(' not in score:
                score = f"{score} ({overs})"
            return f"{name}: {score}" if name and score else score
    for side in payload.get('score_strip') or []:
        score = (side.get('score') or '').replace('*', '').strip()
        if score:
            name = _team_short(
                side.get('team_id') or side.get('name') or side.get('short_name'),
                payload=payload,
            )
            overs = _score_overs(side)
            if overs and '(' not in score:
                score = f"{score} ({overs})"
            return f"{name}: {score}" if name else score
    return ''


def _score_overs(side):
    for key in ('overs', 'over', 'overs_completed', 'overs_text'):
        value = side.get(key)
        if isinstance(value, dict):
            value = value.get('display') or value.get('overs')
        if value not in (None, ''):
            return str(value).strip().removesuffix(' ov')
    return ''


def _current_batter_summary(payload):
    batters = payload.get('now_batting')
    if not isinstance(batters, dict):
        return ''
    items = []
    for key in ('b1', 'b2'):
        player = batters.get(key)
        if not isinstance(player, dict) or not player.get('name'):
            continue
        stats = player.get('stats') or {}
        items.append(
            f"{player['name']} {stats.get('runs', 0)}"
            f"({stats.get('balls', 0)})"
        )
    return ', '.join(items)


def _partnership_summary(payload):
    candidates = [payload, payload.get('now_batting')]
    candidates.extend(
        inning for inning in payload.get('innings') or []
        if isinstance(inning, dict)
    )
    candidates.extend(
        side for side in payload.get('score_strip') or []
        if isinstance(side, dict) and side.get('currently_batting')
    )
    for candidate in candidates:
        if not isinstance(candidate, dict):
            continue
        partnership = next(
            (value for key, value in candidate.items()
             if 'partnership' in key.casefold()),
            None,
        )
        if isinstance(partnership, dict):
            stats = partnership.get('stats') or partnership
            runs = stats.get('runs', stats.get('run', ''))
            balls = stats.get('balls', stats.get('ball', ''))
            if runs != '' and balls != '':
                return f"Partnership {runs}({balls})"
        elif isinstance(partnership, str) and partnership.strip():
            return f"Partnership {partnership.strip()}"

        runs = candidate.get('partnership_runs')
        balls = candidate.get('partnership_balls')
        if runs is not None and balls is not None:
            return f"Partnership {runs}({balls})"
    return ''


def _over_info(payload, inning_no):
    candidates = [
        str(payload.get(key) or '').strip()
        for key in ('info', 'secondary_info')
    ]
    candidates = [value for value in candidates if value]
    if inning_no >= 2:
        chase = next(
            (value for value in candidates
             if re.search(r'\bneed\b.*\bruns?\b', value, re.IGNORECASE)),
            None,
        )
        if chase:
            return chase
    return candidates[0] if candidates else ''


def _current_bowler_summary(payload, commentary_ball=None):
    bowling = payload.get('now_bowling')
    if not isinstance(bowling, dict):
        return ''
    candidates = [bowling.get('b1'), bowling.get('b2')]
    name_hint = ''
    if commentary_ball:
        for comment in commentary_ball.get('comments') or []:
            message = comment.get('message') or ''
            match = re.search(r'Bowler:\s*([^.;]+)', message, re.IGNORECASE)
            if match:
                name_hint = match.group(1).strip()
                break
    selected = None
    if name_hint:
        selected = next(
            (item for item in candidates if isinstance(item, dict)
             and item.get('name', '').casefold() == name_hint.casefold()),
            None,
        )
    if selected is None:
        selected = next((item for item in candidates if isinstance(item, dict)
                         and item.get('name')), None)
    if not selected:
        return ''
    stats = selected.get('stats') or {}
    return (
        f"{selected['name']} {stats.get('wickets', 0)}/"
        f"{stats.get('runs', 0)} ({stats.get('overs', '0')} ov, "
        f"Econ {stats.get('economy', '-')})"
    )


def _toss_event(fixture, payload):
    decision = str(payload.get('toss_decision') or '').strip().upper()
    winner = payload.get('toss_won_by')
    secondary = str(payload.get('secondary_info') or '')
    if not decision:
        match = re.search(r'elected to\s+(bat|bowl)', secondary, re.IGNORECASE)
        if match:
            decision = match.group(1).upper()
    if winner in (None, '') and secondary:
        match = re.match(r'(.+?)\s+elected to\s+(?:bat|bowl)', secondary,
                         re.IGNORECASE)
        if match:
            winner = match.group(1).strip()
    if decision not in ('BAT', 'BOWL') or winner in (None, ''):
        return None
    team = _team_short(winner, fixture, payload)
    if not team:
        return None
    verb = 'Bat' if decision == 'BAT' else 'Bowl'
    return {
        'type': 'toss',
        'key': 'toss',
        'title': _match_title(fixture),
        'body': f"TOSS: {team} opt to {verb} 🏏",
        'url': f"/match-{fixture.Match_No}/FRScore",
    }


def _result_event(fixture, payload):
    status = str(payload.get('match_status') or '').strip().casefold()
    terminal = any(word in status for word in
                   ('result', 'complete', 'finished', 'ended', 'abandoned', 'no result'))
    winner = payload.get('winner_team')
    if not terminal and not winner:
        return None
    winner_label = _team_short(winner, fixture, payload) if winner else ''
    candidates = [
        str(payload.get(key) or '').strip()
        for key in ('info', 'secondary_info', 'description')
    ]
    result = next(
        (candidate for candidate in candidates
         if re.search(r'\b(won|tied|draw|abandoned|no result)\b',
                      candidate, re.IGNORECASE)),
        '',
    )
    if not result and winner_label:
        result = f"{winner_label} won."
    if not result:
        result = 'The match has ended.'
    return {
        'type': 'result',
        'key': 'result',
        'title': _match_title(fixture),
        'body': f"COMPLETED: {result} 🏆"[:220],
        'url': f"/match-{fixture.Match_No}/FRScore",
    }


def _inning_number(inning, fallback):
    try:
        return int(inning.get('inningNumber') or inning.get('innings_no') or fallback)
    except (TypeError, ValueError):
        return fallback


def _commentary_balls(commentary):
    balls = []
    for fallback, response in enumerate(commentary or [], start=1):
        if not isinstance(response, dict):
            continue
        inning = response.get('inning')
        if not isinstance(inning, dict):
            continue
        inning_no = _inning_number(inning, fallback)
        for over in inning.get('overs') or []:
            if not isinstance(over, dict):
                continue
            over_no = over.get('overNumber')
            for ball in over.get('balls') or []:
                if not isinstance(ball, dict):
                    continue
                try:
                    marker = int(ball.get('totalBallNumber') or ball.get('id'))
                except (TypeError, ValueError):
                    continue
                balls.append((inning_no, marker, over_no, ball))
    return sorted(balls, key=lambda row: (row[0], row[1]))


def _normalized_player_name(name):
    return re.sub(r'[^a-z0-9]', '', str(name or '').casefold())


def _wicket_batter(payload, inning_no, comments):
    name = ''
    for comment in comments:
        message = str(comment.get('message') or '')
        match = re.search(r'\bOUT!\s+.*?\bto\s+(.+?)(?:[.,]|$)', message,
                          re.IGNORECASE)
        if match:
            name = match.group(1).strip()
            break
    for fallback, inning in enumerate(payload.get('innings') or [], start=1):
        if (not isinstance(inning, dict)
                or _inning_number(inning, fallback) != inning_no):
            continue
        wanted = _normalized_player_name(name)
        batter = next(
            (row for row in inning.get('batting') or []
             if isinstance(row, dict) and wanted
             and _normalized_player_name(row.get('name')) == wanted),
            None,
        )
        if batter:
            return (f"{batter.get('name') or name} "
                    f"{batter.get('runs', '')}({batter.get('balls', '')})").strip()
    return name


def _milestone_events(fixture, payload, state):
    seen = state.get('milestones')
    if not isinstance(seen, dict):
        seen = {}
    events = []
    for fallback, inning in enumerate(payload.get('innings') or [], start=1):
        if not isinstance(inning, dict):
            continue
        inning_no = _inning_number(inning, fallback)
        for batter in inning.get('batting') or []:
            if not isinstance(batter, dict) or not batter.get('name'):
                continue
            try:
                runs = int(batter.get('runs') or 0)
                balls = int(batter.get('balls') or 0)
            except (TypeError, ValueError):
                continue
            identity = str(batter.get('slug') or batter.get('player_id')
                           or batter['name']).casefold()
            player_key = f"{inning_no}:{identity}"
            sent = set(seen.get(player_key) or [])
            for milestone in (50, 100):
                if runs >= milestone and milestone not in sent:
                    not_out = (
                        str(batter.get('out_str') or '').strip().casefold()
                        == 'not out'
                    )
                    icon = '⚪' if milestone == 50 else '🟡'
                    label = 'FIFTY' if milestone == 50 else 'CENTURY'
                    events.append({
                        'type': 'milestone',
                        'key': f"milestone-{inning_no}-{identity}-{milestone}",
                        'title': _match_title(fixture),
                        'body': f"{label}: {batter['name']} "
                                f"{runs}{'*' if not_out else ''}({balls}) {icon}",
                        'url': f"/match-{fixture.Match_No}/FRScore",
                    })
                    sent.add(milestone)
            if sent:
                seen[player_key] = sorted(sent)
    state['milestones'] = seen
    return events


def _innings_start_events(fixture, payload, commentary, state):
    sent = state.get('innings_started')
    if not isinstance(sent, dict):
        sent = {}
    feed_teams = {}
    for side in payload.get('score_strip') or []:
        if not isinstance(side, dict):
            continue
        name = side.get('name') or side.get('p_name') or side.get('short_name')
        team_id = side.get('team_id')
        if team_id is not None and name:
            feed_teams[str(team_id)] = _team_short(name, fixture, payload)
    teams = {}
    for fallback, inning in enumerate(payload.get('innings') or [], start=1):
        if isinstance(inning, dict):
            inning_no = _inning_number(inning, fallback)
            team_id = inning.get('batting_team_id')
            teams[inning_no] = (_team_short(team_id, fixture, payload)
                                or feed_teams.get(str(team_id), ''))
    for fallback, response in enumerate(commentary or [], start=1):
        inning = response.get('inning') if isinstance(response, dict) else None
        if isinstance(inning, dict):
            inning_no = _inning_number(inning, fallback)
            team_id = inning.get('battingTeamId')
            teams.setdefault(
                inning_no,
                _team_short(team_id, fixture, payload)
                or feed_teams.get(str(team_id), ''),
            )
    events = []
    for inning_no, marker, over_no, ball in _commentary_balls(commentary):
        if inning_no not in (1, 2):
            continue
        try:
            ball_no = int(ball.get('ballNumber') or 0)
            over_number = int(over_no or 0)
        except (TypeError, ValueError):
            continue
        if over_number != 1 or (ball_no != 1 and marker != 1):
            continue
        inning_key = str(inning_no)
        if sent.get(inning_key):
            continue
        ordinal = num_suffix(inning_no)
        team = teams.get(inning_no)
        body = (f"INN START: {ordinal} Inns - {team} starting 🏏"
                if team else f"INN START: {ordinal} Inns starting 🏏")
        events.append({
            'type': 'innings',
            'key': f"innings-start-{inning_no}",
            'title': _match_title(fixture),
            'body': body,
            'url': f"/match-{fixture.Match_No}/FRScore",
        })
        sent[inning_key] = True
    state['innings_started'] = sent
    return events


def _event_payloads(fixture, payload, commentary, state):
    events = []
    for key, event in (
        ('toss', _toss_event(fixture, payload)),
        ('result', _result_event(fixture, payload)),
    ):
        if event and not state.get(key):
            state[key] = True
            events.append(event)
    events.extend(_milestone_events(fixture, payload, state))
    events.extend(_innings_start_events(fixture, payload, commentary, state))

    balls = _commentary_balls(commentary)
    if not balls:
        return events

    marker_state = state.get('last_ball_by_inning')
    first_observation = not isinstance(marker_state, dict)
    marker_state = marker_state if isinstance(marker_state, dict) else {}
    max_seen = {}
    for inning_no, marker, over_no, ball in balls:
        inning_key = str(inning_no)
        previous = marker_state.get(inning_key)
        try:
            previous = int(previous) if previous is not None else None
        except (TypeError, ValueError):
            previous = None
        max_seen[inning_key] = max(max_seen.get(inning_key, 0), marker)
        if first_observation or previous is None or marker <= previous:
            continue

        comments = ball.get('comments') or []
        over_comment = next(
            (comment for comment in comments
             if str(comment.get('commentTypeId') or '').casefold().replace(' ', '')
             == 'endofover'),
            None,
        )
        if ball.get('isWicket'):
            batter = _wicket_batter(payload, inning_no, comments)
            body = f"WICKET: {batter} 🔴" if batter else "WICKET: A wicket has fallen 🔴"
            events.append({
                'type': 'wicket',
                'key': f"wicket-{inning_no}-{marker}",
                'title': _match_title(fixture),
                'body': body[:220],
                'url': f"/match-{fixture.Match_No}/FRScore",
            })
        if over_comment:
            summary = _score_strip_text(payload)
            batters = _current_batter_summary(payload)
            partnership = _partnership_summary(payload)
            info = _over_info(payload, inning_no)
            details = [value for value in (info, batters, partnership) if value]
            body = summary
            if details:
                body += (' | ' if body else '') + ', '.join(details)
            events.append({
                'type': 'over',
                'key': f"over-{inning_no}-{over_no or marker}",
                'title': _match_title(fixture),
                'body': body or str(over_comment.get('message') or '')[:220],
                'url': f"/match-{fixture.Match_No}/FRScore",
            })

    if first_observation:
        state['last_ball_by_inning'] = max_seen
    else:
        for inning_key, marker in max_seen.items():
            try:
                marker_state[inning_key] = max(int(marker_state.get(inning_key) or 0), marker)
            except (TypeError, ValueError):
                marker_state[inning_key] = marker
        state['last_ball_by_inning'] = marker_state
    return events


def _push_configured():
    return bool(os.environ.get('VAPID_PUBLIC_KEY') and os.environ.get('VAPID_PRIVATE_KEY'))


def _send_event(event):
    if not _push_configured():
        return
    subscriptions = PushSubscription.query.all()
    for subscription in subscriptions:
        preferences = subscription.alerts if isinstance(subscription.alerts, dict) else {}
        if preferences.get(event['type'], True) is False:
            continue
        data = {
            'title': event['title'],
            'body': event['body'],
            'url': event['url'],
            'tag': f"wpl-{event['key']}",
        }
        try:
            webpush(
                subscription_info={
                    'endpoint': subscription.endpoint,
                    'keys': subscription.keys,
                },
                data=json.dumps(data, ensure_ascii=True),
                vapid_private_key=os.environ['VAPID_PRIVATE_KEY'],
                vapid_claims={
                    'sub': os.environ.get('VAPID_SUBJECT', 'mailto:admin@example.com')
                },
                ttl=120,
            )
        except WebPushException as error:
            response = getattr(error, 'response', None)
            if response is not None and response.status_code in (404, 410):
                db.session.delete(subscription)
                db.session.commit()
            else:
                logger.warning("Web Push delivery failed for a subscription: %s", error)
        except Exception:
            logger.exception("Unexpected Web Push delivery failure.")


def _fetch_match_payload(fixture):
    url = render_live_URL(fixture.Team_A, fixture.Team_B, fixture.Match_No, fixture.Date)
    response = requests.get(url, verify=False, timeout=12)
    response.raise_for_status()
    payload = response.json()
    if not isinstance(payload, dict):
        raise ValueError("The live match feed did not return a JSON object.")
    return payload


def _state_row(match_no):
    row = MatchNotificationState.query.filter_by(match_no=str(match_no)).first()
    if row is None:
        row = MatchNotificationState(match_no=str(match_no), state={})
        db.session.add(row)
        db.session.flush()
    return row


def _poll_due(state, now, interval):
    value = state.get('next_poll_at')
    if not value:
        return True
    try:
        due = datetime.fromisoformat(value)
        if due.tzinfo is None:
            due = due.replace(tzinfo=timezone.utc)
        return due <= now
    except (TypeError, ValueError):
        return True


def _poll_fixture(fixture, now):
    row = _state_row(fixture.Match_No)
    state = dict(row.state or {})
    start = _fixture_start(fixture)
    events = []
    start_alert_at = start - timedelta(minutes=5)
    if (not state.get('starting')
            and start_alert_at <= now.astimezone(tz) < start):
        match_number = str(fixture.Match_No)
        events.append({
            'type': 'starting',
            'key': 'starting-5m',
            'title': _match_title(fixture),
            'body': f"MATCH START: Match {match_number} starts in 5 minutes",
            'url': f"/match-{fixture.Match_No}/FRScore",
        })
        state['starting'] = True

    if state.get('result'):
        row.state = state
        db.session.commit()
        for event in events:
            _send_event(event)
        return

    local_now = now.astimezone(tz)
    if start - PREMATCH_LOOKAHEAD > local_now or local_now > start + MATCH_LIFETIME:
        row.state = state
        db.session.commit()
        for event in events:
            _send_event(event)
        return

    is_live = local_now >= start
    interval = LIVE_POLL_SECONDS if is_live else PREMATCH_POLL_SECONDS
    if not _poll_due(state, now, interval):
        row.state = state
        db.session.commit()
        for event in events:
            _send_event(event)
        return

    try:
        payload = _fetch_match_payload(fixture)
        status = str(payload.get('match_status') or '').casefold()
        is_live = bool(payload.get('in_play')) or status in ('live', 'in progress', 'in_progress')
        commentary = []
        if is_live:
            commentary = get_innings_data(
                fixture.Match_ID,
                len(payload.get('innings') or []),
            )
        events.extend(_event_payloads(fixture, payload, commentary, state))
    except (requests.RequestException, ValueError, TypeError):
        logger.exception("Failed to poll notification feed for match %s.", fixture.Match_No)
    except Exception:
        logger.exception("Unexpected notification monitor failure for match %s.", fixture.Match_No)

    interval = LIVE_POLL_SECONDS if is_live else PREMATCH_POLL_SECONDS
    state['next_poll_at'] = (now + timedelta(seconds=interval)).isoformat()
    row.state = state
    db.session.commit()
    for event in events:
        _send_event(event)


@contextmanager
def _worker_lock():
    """Use a PostgreSQL advisory lock to keep multi-worker schedulers single-run."""
    if db.engine.dialect.name != 'postgresql':
        acquired = _sqlite_worker_lock.acquire(blocking=False)
        try:
            yield acquired
        finally:
            if acquired:
                _sqlite_worker_lock.release()
        return

    connection = db.engine.connect()
    acquired = False
    try:
        acquired = bool(connection.exec_driver_sql(
            f"SELECT pg_try_advisory_lock({PUSH_LOCK_KEY})"
        ).scalar())
        yield acquired
    finally:
        if acquired:
            connection.exec_driver_sql(f"SELECT pg_advisory_unlock({PUSH_LOCK_KEY})")
        connection.close()


def run_notification_monitor():
    """Check fixtures near kick-off or in progress and emit newly observed events."""
    if not _push_configured() or PushSubscription.query.count() == 0:
        return
    with _worker_lock() as acquired:
        if not acquired:
            return
        now = _utcnow()
        fixtures = Fixture.query.all()
        for fixture in fixtures:
            if fixture.Team_A == 'TBA' or fixture.Team_B == 'TBA':
                continue
            start = _fixture_start(fixture)
            local_now = now.astimezone(tz)
            if start - PREMATCH_LOOKAHEAD <= local_now <= start + MATCH_LIFETIME:
                try:
                    _poll_fixture(fixture, now)
                except Exception:
                    db.session.rollback()
                    logger.exception(
                        "Could not process notification state for match %s.",
                        fixture.Match_No,
                    )


def public_vapid_key():
    return os.environ.get('VAPID_PUBLIC_KEY', '')


def push_enabled():
    return _push_configured()


def save_subscription(subscription_data, alerts):
    if not isinstance(subscription_data, dict):
        raise ValueError("A valid PushSubscription is required.")
    endpoint = subscription_data.get('endpoint')
    keys = subscription_data.get('keys')
    if not isinstance(endpoint, str) or len(endpoint) > 2048:
        raise ValueError("The push endpoint must be an HTTPS URL.")
    parsed_endpoint = urlsplit(endpoint)
    if parsed_endpoint.scheme != 'https' or not parsed_endpoint.hostname:
        raise ValueError("The push endpoint must be an HTTPS URL.")
    host = parsed_endpoint.hostname.casefold()
    if not (host == 'fcm.googleapis.com'
            or host.endswith('.push.services.mozilla.com')
            or host == 'push.services.mozilla.com'
            or host.endswith('.push.apple.com')):
        raise ValueError("The push endpoint is not from a supported push service.")
    if not isinstance(keys, dict) or not keys.get('p256dh') or not keys.get('auth'):
        raise ValueError("The push subscription is missing encryption keys.")
    existing = PushSubscription.query.filter_by(endpoint=endpoint).first()
    if existing is None:
        existing = PushSubscription(endpoint=endpoint, keys=keys, alerts={})
        db.session.add(existing)
    existing.keys = keys
    existing.alerts = {
        alert_type: bool(alerts.get(alert_type, True))
        for alert_type in ALERT_TYPES
    } if isinstance(alerts, dict) else {alert_type: True for alert_type in ALERT_TYPES}
    db.session.commit()
    return existing


def delete_subscription(endpoint):
    if not isinstance(endpoint, str):
        raise ValueError("A subscription endpoint is required.")
    subscription = PushSubscription.query.filter_by(endpoint=endpoint).first()
    if subscription:
        db.session.delete(subscription)
        db.session.commit()
