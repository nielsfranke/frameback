const CACHE_NAME = 'frameback-v1'

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((cacheNames) => {
        return Promise.all(
          cacheNames
            .filter((name) => name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        )
      }),
    ])
  )
})

self.addEventListener('push', (event) => {
  if (!event.data) return

  let payload
  try {
    payload = event.data.json()
  } catch {
    payload = {
      title: 'Frameback',
      body: event.data.text() || 'New notification',
    }
  }

  const options = {
    body: payload.body || 'New notification',
    icon: payload.icon || '/brand/icon-192.svg',
    badge: payload.badge || '/brand/icon-192.svg',
    tag: payload.tag || 'default',
    data: payload.data || {},
    vibrate: [100, 50, 100],
    requireInteraction: false,
    silent: false,
    renotify: true,
    actions: payload.actions || [],
  }

  event.waitUntil(
    self.registration.showNotification(payload.title || 'Frameback', options)
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()

  const data = event.notification.data || {}
  let url = '/admin'

  if (typeof data.url === 'string' && data.url.length > 0) {
    // SECURITY: Only allow same-origin relative paths or matching origin URLs
    try {
      const resolved = new URL(data.url, self.location.origin)
      if (resolved.origin === self.location.origin) {
        url = resolved.pathname + resolved.search + resolved.hash
      }
    } catch {
      url = '/admin'
    }
  } else {
    switch (data.type) {
      case 'CLIENT_COMMENT':
      case 'VIDEO_APPROVAL':
      case 'CLIENT_UPLOAD':
      case 'SHARE_ACCESS':
        if (data.projectId) {
          url = `/admin/projects/${data.projectId}`
        }
        break
      case 'ADMIN_ACCESS':
      case 'SECURITY_ALERT':
        url = '/admin/security'
        break
      default:
        url = '/admin'
    }
  }

  if (event.action === 'dismiss') return

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if (client.url.includes('/admin') && 'focus' in client) {
          if ('navigate' in client) {
            try {
              await client.navigate(url)
            } catch {
              // ignore navigation errors on detached tabs
            }
          }
          return client.focus()
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(url)
      }
    })
  )
})

self.addEventListener('notificationclose', () => {})

self.addEventListener('message', (event) => {
  if (event.origin && event.origin !== self.location.origin) return
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})
