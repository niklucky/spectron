import { IssueInputError } from "../issues";
/**
 * A request refused before it left, because the integration was turned off.
 * The remote side has certainly not seen it, so a create marked as pending
 * for this request needs no reconciliation.
 */
export class NotSent extends IssueInputError {}
