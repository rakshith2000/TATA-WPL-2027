import warnings
from flask import Blueprint, abort, jsonify, request
from urllib.parse import urlsplit

from .services.toppers import get_stats
from .services.live import (get_matchInfo, get_scoreCard, get_liveScore,
                            get_matchOvers, get_liveSquad, get_liveStrip)
from .services import predictor
from .services.notifications import (ALERT_TYPES, delete_subscription,
                                     public_vapid_key, push_enabled,
                                     save_subscription)

warnings.filterwarnings("ignore")

api = Blueprint('api', __name__)


def _require_same_origin():
    origin = request.headers.get('Origin')
    if not origin:
        abort(403)
    try:
        parsed_origin = urlsplit(origin)
    except ValueError:
        abort(403)
    if not parsed_origin.netloc or parsed_origin.netloc.casefold() != request.host.casefold():
        abort(403)

@api.route('/api/stats')
def api_stats():
    """Return JSON for the stats (used by API)."""
    return jsonify(get_stats())

@api.route('/api/match-<match>/matchInfo')
def api_match_info(match):
    """Return JSON for the match info (used by API)."""
    return jsonify(get_matchInfo(match))

@api.route('/api/match-<match>/scoreCard')
def api_scoreCard(match):
    """Return JSON for the scoreCard (used by API)."""
    return jsonify(get_scoreCard(match))

@api.route('/api/match-<match>/liveScore')
def api_liveScore(match):
    """Return JSON for the scoreCard (used by API)."""
    return jsonify(get_liveScore(match))

@api.route('/api/match-<match>/Overs')
def api_match_overs(match):
    """Return JSON for the match overs (used by API)."""
    return jsonify(get_matchOvers(match))

@api.route('/api/match-<match>/Graphs')
def api_match_graphs(match):
    """Manhattan / worm / phase charts.

    They are drawn from the same ball-by-ball innings feed the overs list
    reads, so this is get_matchOvers under a second name rather than its own
    fetch — one upstream call either way, and the two tabs can never disagree.
    """
    return jsonify(get_matchOvers(match))

@api.route('/api/match-<match>/liveSquad')
def api_liveSquad(match):
    """Return JSON for the liveSquad (used by API)."""
    return jsonify(get_liveSquad(match))

@api.route('/api/match-<match>/liveStrip')
def api_liveStrip(match):
    """Scores + status for one in-progress match, polled by the fixtures list."""
    resp = jsonify(get_liveStrip(match))
    resp.headers['Cache-Control'] = 'no-store'
    return resp

# ---------------------------------------------------------------- predictor
# All three are read-only: they answer from the live table and the fixture list
# and never write. Picks live in the caller's browser, not in the database.

@api.route('/api/predictor/state')
def api_predictor_state():
    """Fixtures, the live table and the per-match prices. Fetched once."""
    resp = jsonify(predictor.get_state())
    resp.headers['Cache-Control'] = 'no-store'
    return resp

@api.route('/api/predictor/simulate', methods=['POST'])
def api_predictor_simulate():
    """The standings a set of picks produces, plus odds for everything unpicked.

    `replay` throws the real results away and plays the whole season out from an
    empty table; without it, only matches that have not been played yet are open.
    """
    body = request.get_json(silent=True) or {}
    resp = jsonify(predictor.simulate(body.get('picks') or {},
                                      replay=bool(body.get('replay'))))
    resp.headers['Cache-Control'] = 'no-store'
    return resp

@api.route('/api/predictor/impact', methods=['POST'])
def api_predictor_impact():
    """How far one result would move every side's top-four chance."""
    body = request.get_json(silent=True) or {}
    return jsonify(predictor.impact(str(body.get('match') or ''),
                                    body.get('picks') or {},
                                    replay=bool(body.get('replay'))))


@api.route('/api/notifications/config')
def api_notifications_config():
    return jsonify({
        'enabled': push_enabled(),
        'publicKey': public_vapid_key(),
        'alertTypes': list(ALERT_TYPES),
    })


@api.route('/api/notifications/subscribe', methods=['POST'])
def api_notifications_subscribe():
    _require_same_origin()
    body = request.get_json(silent=True) or {}
    try:
        save_subscription(body.get('subscription'), body.get('alerts'))
    except ValueError as error:
        return jsonify({'error': str(error)}), 400
    return jsonify({'status': 'subscribed'}), 201


@api.route('/api/notifications/unsubscribe', methods=['POST'])
def api_notifications_unsubscribe():
    _require_same_origin()
    body = request.get_json(silent=True) or {}
    try:
        delete_subscription(body.get('endpoint'))
    except ValueError as error:
        return jsonify({'error': str(error)}), 400
    return jsonify({'status': 'unsubscribed'})