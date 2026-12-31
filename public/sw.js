self.addEventListener("push",event=>{
  let alert;
  try { alert=event.data.json(); } catch { alert={}; }
  event.waitUntil(self.registration.showNotification(alert?.title || "熬鹰提醒",{
    body: alert?.body || "打开看板查看交易记录",
    icon: "/icon-192.png?v=eagle2",
    tag: alert?.id,
    timestamp: alert?.at
  }));
});
self.addEventListener("notificationclick",event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const tabs=await self.clients.matchAll({type:"window",includeUncontrolled:true});
    for (const tab of tabs) {
      if (new URL(tab.url).origin!==self.location.origin) continue;
      await tab.focus();
      tab.postMessage("eagle-view");
      return;
    }
    await self.clients.openWindow("/#eagle-trades");
  })());
});
