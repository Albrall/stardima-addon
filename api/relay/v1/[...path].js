import { handleVercelRelay } from '../../../deploy/vercel/relay-adapter.js';

export default function relayHandler(req, res) {
  return handleVercelRelay(req, res);
}
