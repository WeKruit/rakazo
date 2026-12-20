# Providers

One folder per vendor. A file here speaks that vendor's HTTP API and returns the vendor's answer. Business decisions stay in the recruiting operations that call these clients.

Imports may go to `contracts`, `logging`, and `adapter-kit`. They do not go to `apps`, `db`, `agent`, or `domain`. The Instantly emulator still reads one send-window helper from adapters until that helper moves with the rest of the mail client.
