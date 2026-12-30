import { REPLY_CID_MISMATCH } from '@antiphony/core/appview/services/audio-posts';
import {
    AUTHORITY_CUSTODY_UNPROVEN,
    AUTHORITY_NOT_REGISTERED,
    DID_CUSTODY_DISPROVED,
    DID_IN_USE,
    DID_REGISTERED_DIFFERENTLY,
    DID_TAKEN,
    DID_UNREACHABLE,
    DIDS_UNAVAILABLE,
} from '@antiphony/core/appview/services/did-registry';
import { SPACE_NOT_EMPTY } from '@antiphony/core/appview/services/spaces';

/**
 * Layer 2 (internal call-and-response AppView & legacy hosted/custodial)
 * domain error code → XRPC error symbol mappings.
 */
export const APPVIEW_XRPC_ERROR_SYMBOLS: Record<string, string> = {
    [REPLY_CID_MISMATCH]: 'ReplyCidMismatch',
    POST_DELETED: 'PostDeleted',
    SPACES_UNAVAILABLE: 'SpacesUnavailable',
    [SPACE_NOT_EMPTY]: 'SpaceNotEmpty',
    [AUTHORITY_NOT_REGISTERED]: 'AuthorityNotRegistered',
    [AUTHORITY_CUSTODY_UNPROVEN]: 'AuthorityCustodyUnproven',
    [DID_TAKEN]: 'DidTaken',
    [DID_REGISTERED_DIFFERENTLY]: 'DidRegisteredDifferently',
    [DID_CUSTODY_DISPROVED]: 'DidCustodyDisproved',
    [DID_UNREACHABLE]: 'DidUnreachable',
    [DIDS_UNAVAILABLE]: 'DidsUnavailable',
    [DID_IN_USE]: 'DidInUse',
};
