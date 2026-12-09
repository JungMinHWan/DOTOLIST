const CACHE_NAME = 'todo-list-cache-v65';

// 설치 단계: 대기 없이 즉시 활성화
self.addEventListener('install', (event) => {
  self.skipWaiting();
});

// 활성화 단계: 제어권 즉시 획득 및 모든 이전 캐시 제거
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cache) => {
          console.log('Purging old cache:', cache);
          return caches.delete(cache);
        })
      );
    }).then(() => self.clients.claim())
  );
});

// 페치 단계: POST 및 서버 함수 요청은 서비스 워커를 거치지 않고 브라우저가 직접 처리
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || event.request.url.includes('/.netlify/functions/')) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => {
      return caches.match(event.request);
    })
  );
});

// 백그라운드 푸시 알림 수신
self.addEventListener('push', (event) => {
  let data = { title: 'Grow Quest', body: '할 일 예약 알림이 도착했습니다!' };
  
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: 'Grow Quest', body: event.data.text() };
    }
  }

  const options = {
    body: data.body,
    icon: './images/logo.png',
    badge: './images/logo.png',
    vibrate: [100, 50, 100],
    data: data.data || {}
  };

  event.waitUntil(
    self.registration.showNotification(data.title, options)
  );
});

// 알림 클릭 핸들러: 앱 활성화 또는 새 창 오픈
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // 이미 열려 있는 탭이 있다면 포커스
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      // 없으면 신규 윈도우 오픈
      if (clients.openWindow) {
        return clients.openWindow('/');
      }
    })
  );
});

