// Emailed links (a new password, a sign-in link) open the app's home page with a token after the #. This sends them on to
// the account screens. Put it on your home page: <script src="/account/links.js"></script>
if (/^#(reset-token|magic-token|two-factor)=/.test(window.location.hash)) window.location.replace(`/account/${window.location.hash}`);
