import { randomBytes } from "crypto";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // crockford-ish, no ambiguous chars

function randomId(len = 20): string {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % 32];
  return out;
}

export type IdPrefix =
  | "usr" // staff user
  | "ses" // staff session
  | "tok" // customer access token record
  | "aud" // audit log entry
  | "cus" // customer
  | "veh" // vehicle
  | "lead"
  | "cat" // service category
  | "svc" // service
  | "bof" // service bundle offer
  | "adj" // service vehicle adjustment
  | "aja" // addon vehicle adjustment
  | "add" // addon
  | "res" // resource / bay
  | "blk" // schedule block
  | "bps" // booking pause
  | "apt" // appointment
  | "aps" // appointment service line
  | "qr" // quote request
  | "qra" // quote request activity (comment or follow-up)
  | "est" // estimate
  | "eli" // estimate line item
  | "job"
  | "insp"
  | "find" // inspection finding
  | "file"
  | "case" // published marketing case study
  | "blg" // public blog post
  | "csm" // case study media link
  | "awr" // additional work request
  | "qc"
  | "inv" // invoice
  | "ij" // invoice-to-job link
  | "ili" // invoice line item
  | "pay"
  | "whe" // webhook event
  | "com" // communication
  | "tpl" // message template
  | "sch" // staff schedule row
  | "exc" // expense category
  | "exp" // expense
  | "rbl" // recurring bill
  | "tsh" // timesheet day
  | "sup" // marketing suppression (do-not-contact)
  | "ocm" // outreach campaign
  | "orc" // outreach recipient
  | "ofc" // new-customer offer claim
  | "chk" // Helcim payment checkout
  | "mpl" // membership plan
  | "mem" // membership
  | "mpd" // membership billing period
  | "mrd" // membership benefit redemption
  | "wpa" // Winter Pass
  | "wpr" // Winter Pass wash redemption
  | "lgc" // customer sign-in code
  | "cse" // customer session
  | "gc" // gift card
  | "gce"; // gift card ledger entry

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomId()}`;
}
