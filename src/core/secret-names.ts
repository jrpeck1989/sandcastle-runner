/** Environment variable names that look like they hold a secret. Shared by env guard and redaction. */
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT\b|PAT_|PRIVATE/i;

/** The same rule as an extended regular expression for `grep -E -i` inside sandboxes. */
export const SECRET_NAME_ERE = "KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PAT$|PAT_|PRIVATE";
