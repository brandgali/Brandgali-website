/* =====================================================================
   FOLLOWS IN FIRESTORE — "Notify Me" now saves follows in Firebase's
   database (Firestore), shared with the BrandGali app.

   WHY: follows used to be OneSignal tags (follow_<brandId>), and OneSignal's
   free plan allows only 2 tags per person, so a third follow silently never
   got alerts. Firestore has no such limit, and the app already uses it, so
   a signed-in person now has ONE list of follows on the website and in the
   app.

   WHERE: one document per signed-in person, follows/{their Firebase uid}:
     brands       ["khaadi", "charcoal"]   brands followed
     emailAlerts  true / false             email sale alerts on or off
   (The app also stores category alerts and phone ids there; this file
   never touches those.) Only the owner can read or change their document
   (Firestore security rules).

   WHO SENDS THE ALERTS: the BrandGali app repo's daily "Send sale alerts"
   job reads these documents and sends both phone notifications and sale
   EMAILS (to followers with emailAlerts on). So scraper.js no longer sends
   emails itself (see the instructions that came with this file).

   HOW IT PLUGS IN: loaded right after brandgali-ui.js, it replaces
   wireNotifyButtons, refreshNotifyButtonsUI and followBrands, the same way
   brandgali-ui.js replaces older functions. Needs the
   firebase-firestore-compat script in the page <head>.

   If Firestore can't load for any reason, this file does nothing and the
   site keeps its previous behaviour.
===================================================================== */
(function () {
  if (typeof firebase === 'undefined' || !firebase.firestore || !isFirebaseConfigured()) {
    console.warn('brandgali-cloud.js: Firestore not available, follows stay as before.');
    return;
  }

  var FieldValue = firebase.firestore.FieldValue;
  var cloudFollows = null; // brand ids for the signed-in person; null until loaded
  var hasEmailSetting = false; // whether their document already says yes/no to emails

  function signedInUid() {
    var auth = getFirebaseAuth();
    var u = auth && auth.currentUser;
    return u && !u.isAnonymous ? u.uid : null;
  }
  function followsDoc(uid) {
    getFirebaseAuth(); // makes sure the Firebase app is initialised
    return firebase.firestore().collection('follows').doc(uid);
  }
  // Every write merges a few fields and notes that the website wrote it.
  function write(uid, fields) {
    fields.platform = 'web';
    fields.updatedAt = FieldValue.serverTimestamp();
    return followsDoc(uid).set(fields, { merge: true });
  }
  function emailPreference() {
    try { return localStorage.getItem('brandgali_email_alerts') !== 'no'; } catch (e) { return true; }
  }
  function setLocalList(ids) {
    try { localStorage.setItem('brandgali_follows', JSON.stringify(ids)); } catch (e) {}
    window.dispatchEvent(new Event('brandgali:followed'));
  }

  // Reads the signed-in person's follows. The first time on this browser it also brings in
  // follows saved here before Firestore (localStorage), and records their email choice.
  async function loadFollows(uid) {
    var snap = await followsDoc(uid).get();
    var data = snap.exists ? snap.data() : {};
    var brands = Array.isArray(data.brands) ? data.brands.slice() : [];
    hasEmailSetting = typeof data.emailAlerts === 'boolean';
    var mergedKey = 'brandgali_cloud_merged_' + uid;
    var merged = false;
    try { merged = !!localStorage.getItem(mergedKey); } catch (e) {}

    if (!merged) {
      var extra = getFollows().filter(function (id) { return brands.indexOf(id) < 0; });
      var fields = {};
      if (extra.length) fields.brands = FieldValue.arrayUnion.apply(null, extra);
      if (!hasEmailSetting) { fields.emailAlerts = emailPreference(); hasEmailSetting = true; }
      if (Object.keys(fields).length) await write(uid, fields);
      brands = brands.concat(extra);
      try { localStorage.setItem(mergedKey, '1'); } catch (e) {}
    } else if (hasEmailSetting) {
      // Keep the site's email toggle in step with the account (it may have changed in the app).
      try { localStorage.setItem('brandgali_email_alerts', data.emailAlerts ? 'yes' : 'no'); } catch (e) {}
    }
    cloudFollows = brands;
    setLocalList(brands);
  }

  refreshNotifyButtonsUI = async function () {
    var uid = signedInUid();
    var list = uid ? (cloudFollows || getFollows()) : [];
    document.querySelectorAll('.notify-btn[data-notify-brand]').forEach(function (btn) {
      updateNotifyButtonUI(btn, list.indexOf(btn.dataset.notifyBrand) >= 0);
    });
  };

  wireNotifyButtons = function () {
    document.body.addEventListener('click', async function (e) {
      var btn = e.target.closest('.notify-btn[data-notify-brand]');
      if (!btn) return;
      e.preventDefault();

      // Following needs an account: that's what gives the alert job an email to write to.
      var uid = signedInUid();
      if (!uid) { window.dispatchEvent(new Event('brandgali:open-account')); return; }

      var id = btn.dataset.notifyBrand;
      var follow = !btn.classList.contains('following');
      var fields = { brands: follow ? FieldValue.arrayUnion(id) : FieldValue.arrayRemove(id) };
      if (follow && !hasEmailSetting) { fields.emailAlerts = emailPreference(); hasEmailSetting = true; }

      // Update every button for this brand straight away, then save.
      document.querySelectorAll('.notify-btn[data-notify-brand="' + id + '"]').forEach(function (b) { updateNotifyButtonUI(b, follow); });
      try {
        await write(uid, fields);
        var list = (cloudFollows || getFollows()).filter(function (x) { return x !== id; });
        if (follow) list.push(id);
        cloudFollows = list;
        setLocalList(list);
        if (follow) {
          syncFollowIdentityToOneSignal(getAccountEmail()); // keeps OneSignal's email address for this account up to date
          window.dispatchEvent(new Event('brandgali:followed'));
        }
      } catch (err) {
        console.warn('Could not save follow', err);
        document.querySelectorAll('.notify-btn[data-notify-brand="' + id + '"]').forEach(function (b) { updateNotifyButtonUI(b, !follow); });
        alert('Something went wrong saving that. Please try again.');
      }
    });
  };

  followBrands = async function (ids) {
    var uid = signedInUid();
    if (!uid) { window.dispatchEvent(new Event('brandgali:open-account')); return false; }
    var fields = { brands: FieldValue.arrayUnion.apply(null, ids) };
    if (!hasEmailSetting) { fields.emailAlerts = emailPreference(); hasEmailSetting = true; }
    try {
      await write(uid, fields);
      var list = (cloudFollows || getFollows()).slice();
      ids.forEach(function (id) { if (list.indexOf(id) < 0) list.push(id); });
      cloudFollows = list;
      setLocalList(list);
      refreshNotifyButtonsUI();
      return true;
    } catch (err) {
      console.warn('Could not save follows', err);
      return false;
    }
  };

  // The "Also send sale alerts to my email" toggle (account popup) and the homepage
  // "Turn on alerts" button now also save the choice to the account.
  document.addEventListener('change', function (e) {
    if (!e.target || e.target.id !== 'emailAlertsToggle') return;
    var uid = signedInUid();
    if (uid) { write(uid, { emailAlerts: !!e.target.checked }); hasEmailSetting = true; }
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest || !e.target.closest('#turnOnAlerts')) return;
    var uid = signedInUid();
    if (uid) { write(uid, { emailAlerts: true }); hasEmailSetting = true; }
  });

  // Load the account's follows whenever someone signs in. Signed out, every button shows
  // "Notify Me" (the browser's saved list is kept, to be brought into the account at sign-in).
  var auth = getFirebaseAuth();
  if (auth) {
    auth.onAuthStateChanged(function (user) {
      cloudFollows = null;
      hasEmailSetting = false;
      if (user && !user.isAnonymous) {
        loadFollows(user.uid).then(refreshNotifyButtonsUI).catch(function (err) {
          console.warn('Could not load follows', err);
        });
      } else {
        refreshNotifyButtonsUI();
      }
    });
  }
})();
