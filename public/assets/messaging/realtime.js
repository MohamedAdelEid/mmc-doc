import { api } from './api.js';

let sdk;
function loadSdk() {
  if (globalThis.Pusher) return Promise.resolve(globalThis.Pusher);
  if (!sdk) {
    sdk = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/assets/vendor/pusher.js';
      script.onload = () => resolve(globalThis.Pusher);
      script.onerror = () => { script.remove(); reject(new Error('realtime_sdk_unavailable')); };
      document.head.append(script);
    }).catch(error => { sdk = null; throw error; });
  }
  return sdk;
}

export async function connectRealtime(config, { status, changed, unauthorized }) {
  if (!config) {
    status('manual', 'Live updates unavailable');
    return () => {};
  }
  const Pusher = await loadSdk();
  const client = new Pusher(config.key, {
    cluster: config.cluster,
    forceTLS: true,
    enabledTransports: ['ws'],
    disableStats: true,
    channelAuthorization: {
      customHandler: (params, callback) => {
        api('/realtime/authorization', {
          method: 'POST', body: { socket_id: params.socketId, channel_name: params.channelName },
        }).then(result => callback(null, result), error => {
          if (error.status === 401) unauthorized();
          callback(error, null);
        });
      },
    },
  });
  const channel = client.subscribe(config.channel);
  const received = event => {
    if (typeof event?.cursor === 'string' && /^\d{1,20}$/.test(event.cursor)) changed(event.cursor);
  };
  const subscribed = () => {
    status('live', 'Live');
    changed();
  };
  const state = ({ current }) => {
    if (current === 'connected') status('connecting', 'Joining live updates');
    else if (current === 'connecting') status('connecting', 'Connecting');
    else status('offline', 'Reconnecting');
  };
  const subscriptionError = () => status('offline', 'Live updates unavailable');
  channel.bind('pusher:subscription_succeeded', subscribed);
  channel.bind('pusher:subscription_error', subscriptionError);
  channel.bind('conversation.updated', received);
  client.connection.bind('state_change', state);
  return () => {
    channel.unbind('pusher:subscription_succeeded', subscribed);
    channel.unbind('pusher:subscription_error', subscriptionError);
    channel.unbind('conversation.updated', received);
    client.connection.unbind('state_change', state);
    client.disconnect();
    client.unsubscribe(config.channel);
  };
}
