(function () {
  'use strict';

  var panel = document.getElementById('pushSettings');
  if (!panel) return;

  var bell = document.getElementById('pushBell');
  var bellIcon = document.getElementById('pushBellIcon');
  var closeButton = document.getElementById('pushClose');
  var statusEl = document.getElementById('pushStatus');
  var enableButton = document.getElementById('pushEnable');
  var disableButton = document.getElementById('pushDisable');
  var alertInputs = Array.prototype.slice.call(
    panel.querySelectorAll('[data-alert]')
  );
  var config = null;
  var subscription = null;

  function setStatus(message) {
    statusEl.textContent = message;
  }

  function alerts() {
    var values = {};
    alertInputs.forEach(function (input) {
      values[input.getAttribute('data-alert')] = input.checked;
    });
    return values;
  }

  function setAlerts(values) {
    alertInputs.forEach(function (input) {
      var name = input.getAttribute('data-alert');
      input.checked = !values || values[name] !== false;
    });
  }

  function loadAlerts() {
    try {
      var saved = window.localStorage.getItem('wpl.push.alerts');
      setAlerts(saved ? JSON.parse(saved) : null);
    } catch (error) {
      setAlerts(null);
    }
  }

  function saveAlertsLocally() {
    try {
      window.localStorage.setItem('wpl.push.alerts', JSON.stringify(alerts()));
    } catch (error) {
      // Server preferences still save when local storage is unavailable.
    }
  }

  function encodeKey(value) {
    var padding = '='.repeat((4 - value.length % 4) % 4);
    var base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = window.atob(base64);
    var output = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
  }

  function send(path, body) {
    return fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().then(function (data) {
        if (!response.ok) throw new Error(data.error || 'Request failed.');
        return data;
      });
    });
  }

  function saveSubscription() {
    return send('/api/notifications/subscribe', {
      subscription: subscription.toJSON(),
      alerts: alerts()
    });
  }

  function updateButtons() {
    enableButton.hidden = !!subscription;
    disableButton.hidden = !subscription;
    enableButton.disabled = !config || !config.enabled;
    bell.classList.toggle('is-subscribed', !!subscription);
    bellIcon.textContent = subscription ? 'notifications' : 'notifications_none';
    bell.setAttribute(
      'aria-label',
      subscription ? 'Notification settings, enabled' : 'Notification settings, not enabled'
    );
  }

  function load() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) ||
        !('Notification' in window)) {
      setStatus('Push notifications are not supported by this browser.');
      return;
    }

    fetch('/api/notifications/config', { credentials: 'same-origin' })
      .then(function (response) {
        if (!response.ok) throw new Error('Could not load notification settings.');
        return response.json();
      })
      .then(function (data) {
        config = data;
        if (!config.enabled) {
          setStatus('Push notifications are not configured on the server yet.');
          updateButtons();
          return null;
        }
        return navigator.serviceWorker.register('/service-worker.js')
          .then(function (registration) { return registration.pushManager.getSubscription(); });
      })
      .then(function (existing) {
        if (!config || !config.enabled) return;
        subscription = existing;
        if (subscription) {
          setStatus('Notifications are enabled on this device. Choose the alerts you want.');
          return saveSubscription();
        }
        setStatus('Choose alerts, then enable notifications on this device.');
      })
      .then(updateButtons)
      .catch(function (error) {
        setStatus(error.message || 'Could not initialize notifications.');
      });
  }

  bell.addEventListener('click', function () {
    if (typeof panel.showModal === 'function') panel.showModal();
  });

  closeButton.addEventListener('click', function () {
    panel.close();
  });

  panel.addEventListener('click', function (event) {
    if (event.target === panel) panel.close();
  });

  enableButton.addEventListener('click', function () {
    if (!config || !config.enabled) return;
    enableButton.disabled = true;
    Notification.requestPermission().then(function (permission) {
      if (permission !== 'granted') {
        throw new Error('Notification permission was not granted.');
      }
      return navigator.serviceWorker.ready;
    }).then(function (registration) {
      return registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: encodeKey(config.publicKey)
      });
    }).then(function (value) {
      subscription = value;
      return saveSubscription();
    }).then(function () {
      setStatus('Notifications are enabled on this device.');
      updateButtons();
    }).catch(function (error) {
      setStatus(error.message || 'Could not enable notifications.');
      updateButtons();
    });
  });

  disableButton.addEventListener('click', function () {
    if (!subscription) return;
    disableButton.disabled = true;
    send('/api/notifications/unsubscribe', { endpoint: subscription.endpoint })
      .then(function () { return subscription.unsubscribe(); })
      .then(function () {
        subscription = null;
        setStatus('Notifications are turned off on this device.');
        updateButtons();
      })
      .catch(function (error) {
        setStatus(error.message || 'Could not turn off notifications.');
      })
      .then(function () { disableButton.disabled = false; });
  });

  alertInputs.forEach(function (input) {
    input.addEventListener('change', function () {
      saveAlertsLocally();
      if (!subscription) return;
      saveSubscription().then(function () {
        setStatus('Notification preferences saved.');
      }).catch(function (error) {
        setStatus(error.message || 'Could not save notification preferences.');
      });
    });
  });

  loadAlerts();
  load();
})();
