"""Send the sample WPL push alerts to one explicitly selected subscriber."""

import argparse
import json
import os
from pathlib import Path
import sys
import uuid

from flask import Flask
from pywebpush import webpush

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from WPL import db
from WPL.models import PushSubscription


def _test_events():
    title = '[TEST] BLR-W vs MUM-W, 1st Match'
    url = '/match-1/FRScore'
    samples = (
        ('toss', 'TOSS: ENG opt to Bat 🏏'),
        ('starting', 'MATCH START: Match 1 starts in 5 minutes'),
        ('innings', 'INN START: 1st Inns - AUS starting 🏏'),
        (
            'over (1st innings)',
            'RCB: 124/2 (11.4) | RCB opt to Bat, Batter One 17(12), '
            'Batter Two 18(9), Partnership 23(10)',
        ),
        (
            'over (2nd innings)',
            'RCB: 124/2 (11.4) | RCB need 34 runs in 21 balls, '
            'Batter One 17(12), Batter Two 18(9), Partnership 23(10)',
        ),
        ('wicket', 'WICKET: Batter One 72(49) 🔴'),
        ('milestone', 'FIFTY: Batter One 50*(32) ⚪'),
        ('milestone', 'CENTURY: Batter Two 100*(58) 🟡'),
        ('result', 'COMPLETED: ENG won by 7 runs 🏆'),
    )
    run_id = uuid.uuid4().hex
    for index, (alert_type, body) in enumerate(samples, start=1):
        yield {
            'title': title,
            'body': body,
            'url': url,
            'tag': f'wpl-test-{run_id}-{index}',
        }, alert_type


def main():
    parser = argparse.ArgumentParser(
        description='Send nine clearly labeled test push alerts to one subscriber.'
    )
    parser.add_argument(
        '--subscriber-id',
        type=int,
        help='Database ID of the intended PushSubscription.',
    )
    args = parser.parse_args()

    required = ('DATABASE_URL', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY')
    missing = [name for name in required if not os.environ.get(name)]
    if missing:
        parser.error('Set required environment variables: ' + ', '.join(missing))

    app = Flask('push-alert-test')
    app.config['SQLALCHEMY_DATABASE_URI'] = os.environ['DATABASE_URL']
    app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
    db.init_app(app)

    with app.app_context():
        subscriptions = PushSubscription.query.order_by(PushSubscription.id).all()
        if not subscriptions:
            parser.error('No push subscriptions were found in the configured database.')

        print(f'Found {len(subscriptions)} subscription(s):')
        for subscription in subscriptions:
            print(f'  ID {subscription.id}')

        selected_id = args.subscriber_id
        if selected_id is None:
            try:
                selected_id = int(input('Enter the subscriber ID to test: ').strip())
            except ValueError:
                parser.error('Enter a valid integer subscriber ID.')

        subscription = next(
            (item for item in subscriptions if item.id == selected_id),
            None,
        )
        if subscription is None:
            parser.error(f'Subscriber ID {selected_id} was not found.')

        events = list(_test_events())
        print(f'\nPreview for subscriber ID {subscription.id}:')
        for payload, alert_type in events:
            print(f'\n[{alert_type}] {payload["title"]}\n{payload["body"]}')

        print(
            '\nThis sends all nine test alerts directly to this subscriber, '
            'including alert types disabled in its preferences. It does not '
            'change subscriptions, preferences, or match notification state.'
        )
        confirmation = input(
            f'Type SEND {subscription.id} to send the test alerts: '
        ).strip()
        if confirmation != f'SEND {subscription.id}':
            print('Cancelled; no notifications were sent.')
            return 1

        subject = os.environ.get('VAPID_SUBJECT', 'mailto:admin@example.com')
        for index, (payload, alert_type) in enumerate(events, start=1):
            try:
                webpush(
                    subscription_info={
                        'endpoint': subscription.endpoint,
                        'keys': subscription.keys,
                    },
                    data=json.dumps(payload, ensure_ascii=True),
                    vapid_private_key=os.environ['VAPID_PRIVATE_KEY'],
                    vapid_claims={'sub': subject},
                    ttl=120,
                )
                print(f'Sent {index}/{len(events)}: {alert_type}')
            except Exception as error:
                print(
                    f'Failed {index}/{len(events)} ({alert_type}): '
                    f'{type(error).__name__}: {error}',
                    file=sys.stderr,
                )
                return 1

        print('All test alerts were accepted by the push service.')
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
