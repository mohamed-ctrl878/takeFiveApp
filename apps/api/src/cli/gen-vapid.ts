import webpush from 'web-push';

/** Prints a new VAPID key pair for Web Push. Put both lines in apps/api/.env (the private key is a secret). */
const k = webpush.generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}\nVAPID_SUBJECT=mailto:owner@your-rest-domain`);
