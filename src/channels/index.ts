// Channel self-registration barrel.
// Each import triggers the channel module's registerChannelAdapter() call.
//
// The local CLI, Telegram, and Signal ship in this checkout.
// Channel skills copy other adapters from the `channels` branch and append
// their self-registration imports below.

import './cli.js';
import './telegram.js';
import './signal.js';
