// Makes one of the vault's keys away from the page's own thread (about 1.1 million SHA-256 hashes).
import { makeKey } from "../rob.js";
self.onmessage = ({ data: name }) => self.postMessage(makeKey(crypto.getRandomValues(new Uint8Array(32)), name));
