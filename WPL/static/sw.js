self.addEventListener('install', (event) => {
    console.log('Service Worker Installed.');
    event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
    event.waitUntil(clients.claim());
});

self.addEventListener('push', (event) => {
    let message = {};
    try {
        message = event.data ? event.data.json() : {};
    } catch (error) {
        message = { title: 'WPL update', body: event.data ? event.data.text() : '' };
    }

    event.waitUntil(self.registration.showNotification(message.title || 'WPL update', {
        body: message.body || 'There is a new match update.',
        //icon: '/static/images/icons/icon-48.png',
        //badge: '/static/images/icons/icon-48.png',
        tag: message.tag || undefined,
        data: { url: message.url || '/' }
    }));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const target = new URL(event.notification.data && event.notification.data.url || '/',
        self.location.origin);
    if (target.origin !== self.location.origin) return;
    event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
        for (const windowClient of windows) {
            if (new URL(windowClient.url).origin === self.location.origin) {
                return windowClient.navigate(target.href).then(() => windowClient.focus());
            }
        }
        return clients.openWindow(target.href);
    }));
});

self.addEventListener('fetch', (event) => {
    event.respondWith(
        fetch(event.request)
    );
});
