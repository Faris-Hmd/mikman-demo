/**
 * Hotspot utilities, comment parser, and RouterOS on-login script generators.
 */

export function parseRouterDateTime(dateStr: string | null | undefined, timeStr: string | null | undefined): Date | null {
    if (!dateStr || !timeStr) return null;
    let year = 0, month = 0, day = 0;
    const months: Record<string, number> = {
        jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
        jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
    };

    const cleanDate = dateStr.toLowerCase().replace(/\\/g, '/');
    if (/[a-z]/.test(cleanDate)) {
        const parts = cleanDate.split(/[-/]/);
        let mIdx = parts.findIndex(p => months[p.substring(0, 3)] !== undefined);
        if (mIdx !== -1) {
            month = months[parts[mIdx].substring(0, 3)];
            const otherParts = parts.filter((_, idx) => idx !== mIdx);
            if (otherParts.length >= 2) {
                const p0 = parseInt(otherParts[0], 10);
                const p1 = parseInt(otherParts[1], 10);
                if (p0 > 1000) {
                    year = p0;
                    day = p1;
                } else if (p1 > 1000) {
                    year = p1;
                    day = p0;
                } else {
                    day = p0;
                    year = 2000 + p1;
                }
            }
        }
    } else {
        const parts = cleanDate.split(/[-/.]/).map(p => parseInt(p, 10));
        if (parts.length === 3) {
            if (parts[0] > 1000) {
                year = parts[0];
                month = parts[1] - 1;
                day = parts[2];
            } else if (parts[2] > 1000) {
                year = parts[2];
                if (parts[0] > 12) {
                    // dd/mm/yyyy
                    day = parts[0];
                    month = parts[1] - 1;
                } else if (parts[1] > 12) {
                    // mm/dd/yyyy
                    month = parts[0] - 1;
                    day = parts[1];
                } else {
                    // Default mm/dd/yyyy (RouterOS standard)
                    month = parts[0] - 1;
                    day = parts[1];
                }
            } else {
                day = parts[0];
                month = parts[1] - 1;
                year = 2000 + parts[2];
            }
        }
    }

    const tParts = timeStr.split(':').map(p => parseInt(p, 10));
    const hh = tParts[0] || 0;
    const mm = tParts[1] || 0;
    const ss = tParts[2] || 0;

    if (year > 0 && day > 0) {
        return new Date(Date.UTC(year, month, day, hh, mm, ss));
    }
    return null;
}

export const extractMetadataFromComment = (comment: string | null | undefined): { expDate: string | null; loginDate: string | null } => {
    if (!comment) return { expDate: null, loginDate: null };
    const expMatch = comment.match(/(?:^|[|\s])EXP:\s*([^\r\n|]+)/i);
    const loginMatch = comment.match(/(?:^|[|\s])LOGIN:\s*([^\r\n|]+)/i);
    return {
        expDate: expMatch ? expMatch[1].trim() : null,
        loginDate: loginMatch ? loginMatch[1].trim() : null
    };
};

export function parseFlexibleDateString(input: string | null | undefined): string | null {
    if (!input) return null;
    const str = input.trim();
    if (!str) return null;

    const directDate = new Date(str);
    if (!isNaN(directDate.getTime())) {
        return directDate.toISOString();
    }

    const parts = str.split(/\s+/);
    if (parts.length >= 2) {
        const dt = parseRouterDateTime(parts[0], parts[1]);
        if (dt && !isNaN(dt.getTime())) {
            return dt.toISOString();
        }
    } else if (parts.length === 1) {
        const dt = parseRouterDateTime(parts[0], '00:00:00');
        if (dt && !isNaN(dt.getTime())) {
            return dt.toISOString();
        }
    }

    return null;
}

export const parseRevenueCommentMetadata = (comment: string | null | undefined): {
    revenue: number;
    loginAt: string;
    expiresAt: string | null;
    profile: string | null;
} | null => {
    if (!comment) return null;

    const revMatch = comment.match(/(?:^|\||\s)(?:REV|REVENUE)[:= \s]*([0-9]+(?:\.[0-9]+)?)/i);
    if (!revMatch) return null;

    const revStr = revMatch[1].trim();
    const revenue = parseFloat(revStr) || 0;

    const loginMatch = comment.match(/(?:^|\||\s)LOGIN[:= \s]*([^\r\n|]+)/i);
    const expMatch = comment.match(/(?:^|\||\s)EXP[:= \s]*([^\r\n|]+)/i);
    const profileMatch = comment.match(/(?:^|\||\s)PROFILE[:= \s]*([^\r\n|]+)/i);

    const loginStr = loginMatch ? loginMatch[1].trim() : null;
    const expStr = expMatch ? expMatch[1].trim() : null;
    const profileStr = profileMatch ? profileMatch[1].trim() : null;

    const parsedLoginAt = parseFlexibleDateString(loginStr);
    const loginAt = parsedLoginAt || new Date().toISOString();
    const expiresAt = (expStr && expStr.toLowerCase() !== 'unlimited')
        ? parseFlexibleDateString(expStr)
        : null;

    return {
        revenue,
        loginAt,
        expiresAt,
        profile: profileStr
    };
};

export function parseVoucherComment(comment: string | null | undefined): {
    coreComment: string;
    printLabel: string;
    originalCount: number;
    hasSuffix: boolean;
    batchId: string;
    createdAt?: string;
} {
    if (!comment) {
        return {
            coreComment: "",
            printLabel: "",
            originalCount: 1,
            hasSuffix: false,
            batchId: ""
        };
    }

    const cleanComment = comment.replace(/\s*\|\s*/g, ' | ');
    const parts = cleanComment.split(' | ');
    let coreCommentParts: string[] = [];
    let printLabel = "";
    let originalCount = 1;
    let hasSuffix = false;
    let batchId = "";
    let createdAt: string | undefined = undefined;

    // First pass: extract BATCH, standalone batch patterns (batch_... or b_...), DATE, PRINT_LABEL anywhere in comment
    for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const upper = trimmed.toUpperCase();

        if (upper.startsWith('PRINT_LABEL:')) {
            printLabel = trimmed.substring('PRINT_LABEL:'.length).trim();
            continue;
        }

        if (upper.startsWith('DATE:') || upper.startsWith('CREATED:') || upper.startsWith('CREATED_AT:')) {
            createdAt = trimmed.substring(trimmed.indexOf(':') + 1).trim();
            continue;
        }

        if (upper.startsWith('BATCH:') || upper.startsWith('BATCH_ID:')) {
            batchId = trimmed.substring(trimmed.indexOf(':') + 1).trim();
            continue;
        }

        // Match standalone batch id strings like batch_178791056309005231 or b_1787910563090_0567
        if (/^(?:b|batch)_\d{10,13}(?:_\w+)?$/i.test(trimmed)) {
            batchId = trimmed;
            continue;
        }
    }

    // Fallback: If no explicit batchId was found in parts, search full comment string for batch identifiers
    if (!batchId) {
        const batchMatch = comment.match(/(?:BATCH|BATCH_ID)[:=]\s*([^\r\n|]+)/i) || comment.match(/\b((?:b|batch)_\d{10,13}(?:_\w+)?)\b/i);
        if (batchMatch) {
            batchId = batchMatch[1].trim();
        }
    }

    if (!createdAt) {
        const dateMatch = comment.match(/(?:DATE|CREATED|CREATED_AT)[:=]\s*([^\r\n|]+)/i);
        if (dateMatch) {
            createdAt = dateMatch[1].trim();
        }
    }

    // Second pass: extract coreComment, originalCount, suffix before login/exp markers
    for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const upper = trimmed.toUpperCase();

        if (upper.startsWith('PRINT_LABEL:') ||
            upper.startsWith('DATE:') ||
            upper.startsWith('CREATED:') ||
            upper.startsWith('CREATED_AT:') ||
            upper.startsWith('BATCH:') ||
            upper.startsWith('BATCH_ID:') ||
            trimmed === batchId ||
            /^(?:b|batch)_\d{10,13}(?:_\w+)?$/i.test(trimmed)) {
            continue;
        }

        if (upper.startsWith('LOGIN:') ||
            upper.startsWith('EXP:') ||
            upper.startsWith('REV:') ||
            upper.startsWith('PROFILE:') ||
            upper === 'LOGGED') {
            break;
        }

        if (/^\d{1,5}$/.test(trimmed)) {
            originalCount = parseInt(trimmed, 10);
            hasSuffix = true;
            continue;
        }

        coreCommentParts.push(trimmed);
    }

    if (!createdAt && batchId) {
        const match = batchId.match(/(?:b|batch)_(\d{10,13})/i);
        if (match) {
            const rawTs = parseInt(match[1], 10);
            const ts = rawTs < 10000000000 ? rawTs * 1000 : rawTs;
            createdAt = new Date(ts).toISOString();
        }
    }

    return {
        coreComment: coreCommentParts.join(' | '),
        printLabel,
        originalCount,
        hasSuffix,
        batchId,
        createdAt
    };
}

export const chunkArray = <T>(array: T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < array.length; i += size) {
        chunks.push(array.slice(i, i + size));
    }
    return chunks;
};

export const generateRandomString = (length: number): string => {
    const characters = '0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
        result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
};

export const parseValidity = (validity: string): { days: number; time: string } => {
    const daysMatch = validity.match(/(\d+)d/);
    const hoursMatch = validity.match(/(\d+)h/);
    const minsMatch = validity.match(/(\d+)m/);

    const days = daysMatch ? parseInt(daysMatch[1], 10) : 0;
    const hours = hoursMatch ? parseInt(hoursMatch[1], 10) : 0;
    const mins = minsMatch ? parseInt(minsMatch[1], 10) : 0;

    const hh = String(hours).padStart(2, '0');
    const mm = String(mins).padStart(2, '0');

    return { days, time: `${hh}:${mm}:00` };
};

export const generateProfileScript = (validity: string, revenue: any, profileName?: string): string => {
    const { days, time } = parseValidity(validity);
    const isUnlimited = !validity || validity === 'unlimited' || validity === '0d' || validity === '0h' || validity === '0m' || validity === '0' || (days === 0 && time === '00:00:00');

    if (isUnlimited) {
        const revStr = revenue !== undefined && revenue !== null && String(revenue).trim() !== '' ? String(revenue).trim() : '0';
        const profStr = profileName ? String(profileName).replace(/["|]/g, '') : 'unlimited';
        return `# --- 1. Declare All Variables ---\r\n` +
            `:local userNow $user;\r\n` +
            `:local macNow $mac;\r\n` +
            `:local existingSched;\r\n` +
            `:local profileRevenue "${revStr}";\r\n` +
            `:local profileName "${profStr}";\r\n` +
            `:local loginDate [/system clock get date];\r\n` +
            `:local loginTime [/system clock get time];\r\n\r\n` +
            `# --- Auto Lock MAC Address on First Login ---\r\n` +
            `:if ([:len $macNow] = 0) do={\r\n` +
            `    :do { :set macNow [/ip hotspot active get [find user=$userNow] mac-address] } on-error={};\r\n` +
            `};\r\n` +
            `:if ([:len $macNow] = 0) do={\r\n` +
            `    :do { :set macNow [/ip hotspot active get [find address=$address] mac-address] } on-error={};\r\n` +
            `};\r\n` +
            `:if ([:len $macNow] = 0) do={\r\n` +
            `    :do { :set macNow [/ip hotspot host get [find address=$address] mac-address] } on-error={};\r\n` +
            `};\r\n` +
            `:if ([:len $macNow] > 0) do={\r\n` +
            `    :local curMac [/ip hotspot user get [find name=$userNow] mac-address];\r\n` +
            `    :if ([:len $curMac] = 0) do={\r\n` +
            `        /ip hotspot user set [find name=$userNow] mac-address=$macNow;\r\n` +
            `    }\r\n` +
            `};\r\n\r\n` +
            `# --- 2. Check if already processed (avoid re-stamping on reconnect) ---\r\n` +
            `:local existingComment [/ip hotspot user get [find name=$userNow] comment];\r\n` +
            `:local hasLogged [:typeof [:find $existingComment \"LOGGED\"]];\r\n\r\n` +
            `:if ($hasLogged != "num") do={\r\n` +
            `    # First login — stamp metadata for server revenue tracking\r\n` +
            `    /ip hotspot user set [find name=$userNow] comment=($existingComment . \" | LOGIN:\" . $loginDate . \" \" . $loginTime . \" | REV:\" . $profileRevenue . \" | PROFILE:\" . $profileName . \" | LOGGED\");\r\n` +
            `};`;
    }

    const revStr = revenue !== undefined && revenue !== null && String(revenue).trim() !== '' ? String(revenue).trim() : '0';
    const profStr = profileName ? String(profileName).replace(/["|]/g, '') : validity;

    return `# --- 1. Declare All Variables ---\r\n` +
        `:local addDays ${days};\r\n` +
        `:local addHours ${time};\r\n` +
        `:local userNow $user;\r\n` +
        `:local macNow $mac;\r\n` +
        `:local schedName ("kill_" . $userNow);\r\n` +
        `:local profileRevenue "${revStr}";\r\n` +
        `:local profileName "${profStr}";\r\n` +
        `:local existingSched;\r\n` +
        `:local existingComment [/ip hotspot user get [find name=$userNow] comment];\r\n` +
        `:local dateNow;\r\n` +
        `:local timeNow;\r\n` +
        `:local finalTime;\r\n` +
        `:local year;\r\n` +
        `:local month;\r\n` +
        `:local day;\r\n` +
        `:local daysInMonth;\r\n` +
        `:local newDay;\r\n` +
        `:local newMonth;\r\n` +
        `:local newYear;\r\n` +
        `:local dim;\r\n` +
        `:local finalDay;\r\n` +
        `:local finalMonth;\r\n` +
        `:local finalDate;\r\n` +
        `:local onEventText;\r\n\r\n` +
        `# --- Auto Lock MAC Address on First Login ---\r\n` +
        `:if ([:len $macNow] = 0) do={\r\n` +
        `    :do { :set macNow [/ip hotspot active get [find user=$userNow] mac-address] } on-error={};\r\n` +
        `};\r\n` +
        `:if ([:len $macNow] = 0) do={\r\n` +
        `    :do { :set macNow [/ip hotspot active get [find address=$address] mac-address] } on-error={};\r\n` +
        `};\r\n` +
        `:if ([:len $macNow] = 0) do={\r\n` +
        `    :do { :set macNow [/ip hotspot host get [find address=$address] mac-address] } on-error={};\r\n` +
        `};\r\n` +
        `:if ([:len $macNow] > 0) do={\r\n` +
        `    :local curMac [/ip hotspot user get [find name=$userNow] mac-address];\r\n` +
        `    :if ([:len $curMac] = 0) do={\r\n` +
        `        /ip hotspot user set [find name=$userNow] mac-address=$macNow;\r\n` +
        `    }\r\n` +
        `};\r\n\r\n` +
        `# --- 2. Define the on-event script text ---\r\n` +
        `:set onEventText (\"/ip hotspot active remove [find user=$userNow]; /ip hotspot cookie remove [find user=$userNow]; /ip hotspot user disable [find name=$userNow]; /system scheduler remove [find name=$schedName]\");\r\n\r\n` +
        `# --- 3. Check if already logged (avoid re-logging revenue) ---\r\n` +
        `:local isLogged [:len [:find $existingComment \"LOGGED\"]];\r\n\r\n` +
        `:if ($isLogged > 0) do={\r\n` +
        `    # Relogin - Skip logging revenue. Check if scheduler is missing and recreate if needed\r\n` +
        `    :set existingSched [/system scheduler find name=$schedName];\r\n` +
        `    :if ([:len $existingSched] = 0) do={\r\n` +
        `        :local expIdx [:find $existingComment "EXP:"];\r\n` +
        `        :if ([:typeof $expIdx] = "num") do={\r\n` +
        `            :local expStr [:pick $existingComment ($expIdx + 4) ($expIdx + 25)];\r\n` +
        `            :local spaceIdx [:find $expStr " "];\r\n` +
        `            :local expDate [:pick $expStr 0 $spaceIdx];\r\n` +
        `            :local expTime [:pick $expStr ($spaceIdx + 1) ($spaceIdx + 9)];\r\n` +
        `            /system scheduler add name=$schedName start-date=$expDate start-time=$expTime interval=0s on-event=$onEventText policy=read,write,policy,test,api,password;\r\n` +
        `        }\r\n` +
        `    }\r\n` +
        `} else={\r\n` +
        `    # --- 4. First Login Logic ---\r\n` +
        `    :set dateNow [/system clock get date];\r\n` +
        `    :set timeNow [/system clock get time];\r\n` +
        `    :set finalTime ($timeNow + $addHours);\r\n\r\n` +
        `    # Handle Time Overflows\r\n` +
        `    :while ($finalTime >= 1d00:00:00) do={\r\n` +
        `        :set finalTime ($finalTime - 1d00:00:00);\r\n` +
        `        :set addDays ($addDays + 1);\r\n` +
        `    };\r\n\r\n` +
        `    # Robust Date Parsing (supports both mmm/dd/yyyy and yyyy-mm-dd)\r\n` +
        `    :local hasSlash [:typeof [:find $dateNow "/"]];\r\n` +
        `    :if ($hasSlash = "num") do={\r\n` +
        `        :local mStr [:pick $dateNow 0 3];\r\n` +
        `        :local dStr [:pick $dateNow 4 6];\r\n` +
        `        :local yStr [:pick $dateNow 7 11];\r\n` +
        `        :set year [:tonum $yStr];\r\n` +
        `        :set day [:tonum $dStr];\r\n` +
        `        :local months {"jan"=1;"feb"=2;"mar"=3;"apr"=4;"may"=5;"jun"=6;"jul"=7;"aug"=8;"sep"=9;"oct"=10;"nov"=11;"dec"=12};\r\n` +
        `        :set month ($months->$mStr);\r\n` +
        `    } else={\r\n` +
        `        :set year [:tonum [:pick $dateNow 0 4]];\r\n` +
        `        :set month [:tonum [:pick $dateNow 5 7]];\r\n` +
        `        :set day [:tonum [:pick $dateNow 8 10]];\r\n` +
        `    };\r\n\r\n` +
        `    :set daysInMonth [:toarray "31,28,31,30,31,30,31,31,30,31,30,31"];\r\n` +
        `    :set newDay ($day + $addDays);\r\n` +
        `    :set newMonth $month;\r\n` +
        `    :set newYear $year;\r\n\r\n` +
        `    # Calendar Rollover Math\r\n` +
        `    :while ($newDay > 0) do={\r\n` +
        `        :set dim [:tonum [:pick $daysInMonth ($newMonth - 1)]];\r\n` +
        `        :if ($newMonth = 2 && (($newYear - (($newYear / 4) * 4)) = 0)) do={ :set dim 29 };\r\n\r\n` +
        `        :if ($newDay > $dim) do={\r\n` +
        `            :set newDay ($newDay - $dim);\r\n` +
        `            :set newMonth ($newMonth + 1);\r\n` +
        `            :if ($newMonth > 12) do={\r\n` +
        `                :set newMonth 1;\r\n` +
        `                :set newYear ($newYear + 1);\r\n` +
        `            };\r\n` +
        `        } else={\r\n` +
        `            # Format Final Date and Create Scheduler\r\n` +
        `            :set finalDay [:pick [:tostr (100 + $newDay)] 1 3];\r\n` +
        `            :set finalMonth [:pick [:tostr (100 + $newMonth)] 1 3];\r\n` +
        `            \r\n` +
        `            :if ($hasSlash = "num") do={\r\n` +
        `                :local monthNames {"1"="jan";"2"="feb";"3"="mar";"4"="apr";"5"="may";"6"="jun";"7"="jul";"8"="aug";"9"="sep";"10"="oct";"11"="nov";"12"="dec"};\r\n` +
        `                :local mName ($monthNames->[:tostr $newMonth]);\r\n` +
        `                :set finalDate ($mName . "/" . $finalDay . "/" . $newYear);\r\n` +
        `            } else={\r\n` +
        `                :set finalDate ($newYear . "-" . $finalMonth . "-" . $finalDay);\r\n` +
        `            };\r\n` +
        `            \r\n` +
        `            /system scheduler add name=$schedName start-date=$finalDate start-time=$finalTime interval=0s on-event=$onEventText policy=read,write,policy,test,api,password;\r\n` +
        `            \r\n` +
        `            # Save expiration + revenue metadata + LOGGED flag in comment\r\n` +
        `            :if ([:len $existingComment] > 0) do={\r\n` +
        `                /ip hotspot user set [find name=$userNow] comment=($existingComment . " | EXP:" . $finalDate . " " . $finalTime . " | LOGIN:" . $dateNow . " " . $timeNow . " | REV:" . $profileRevenue . " | PROFILE:" . $profileName . " | LOGGED");\r\n` +
        `            } else={\r\n` +
        `                /ip hotspot user set [find name=$userNow] comment=("EXP:" . $finalDate . " " . $finalTime . " | LOGIN:" . $dateNow . " " . $timeNow . " | REV:" . $profileRevenue . " | PROFILE:" . $profileName . " | LOGGED");\r\n` +
        `            };\r\n` +
        `            :set newDay 0;\r\n` +
        `        };\r\n` +
        `    };\r\n` +
        `}`;
};

export function resolvePrintLabelFromProfile(profileObj: any): string {
    if (!profileObj) return '';
    const onLogin = profileObj['on-login'] || '';
    let metadataStr = '';
    if (onLogin.includes('#METADATA:')) {
        const match = onLogin.match(/#METADATA:([^\r\n]+)/);
        if (match) metadataStr = match[1];
    } else if (profileObj.comment && profileObj.comment.includes('PRINT_LABEL:')) {
        metadataStr = profileObj.comment;
    }
    if (metadataStr) {
        const parts = metadataStr.split('|');
        const labelPart = parts.find(part => part.startsWith('PRINT_LABEL:'));
        if (labelPart) return labelPart.replace('PRINT_LABEL:', '').trim();
    }
    return '';
}

export function resolveLimitBytes(user: any, profileObj: any): number {
    const userLimit = parseInt(user['limit-bytes-total'], 10) || 0;
    if (userLimit > 0) return userLimit;

    if (!profileObj) return 0;
    let profileLimit = parseInt(profileObj['limit-bytes-total'], 10) || 0;
    if (!profileLimit && profileObj.limitMB) {
        profileLimit = parseInt(profileObj.limitMB, 10) * 1024 * 1024;
    }
    if (!profileLimit) {
        const onLogin = profileObj['on-login'] || '';
        const comment = profileObj.comment || '';
        const textToSearch = `${onLogin}\n${comment}`;
        if (textToSearch.includes('LIMIT:')) {
            const limitMatch = textToSearch.match(/LIMIT:(\d+)/);
            if (limitMatch) {
                profileLimit = parseInt(limitMatch[1], 10) * 1024 * 1024;
            }
        }
    }
    return profileLimit;
}

export function isVoucherInUse(user: any, { sched, session }: { sched?: any; session?: any }): boolean {
    const hasSchedule = !!sched;
    const hasLoginStamp = user.comment && user.comment.includes(' | LOGIN:');
    const hasActiveSession = !!session;
    const hasBytesUsed = (parseInt(user['bytes-in'], 10) || 0) + (parseInt(user['bytes-out'], 10) || 0) > 0;
    return hasSchedule || hasLoginStamp || hasActiveSession || hasBytesUsed;
}

export function normalizeProfile(p: any): {
    name: string;
    validity: string;
    limitMB: number;
    price?: number;
    revenue?: number;
    printLabel: string;
    rateLimit?: string;
    comment: string;
    isUnlimited: boolean;
    raw: any;
} {
    if (!p) {
        return {
            name: '',
            validity: 'unlimited',
            limitMB: 0,
            printLabel: '',
            comment: '',
            isUnlimited: true,
            raw: p
        };
    }

    let comment = p.comment || '';
    const onLogin = p['on-login'] || (p as any).onlogin || '';
    let validity = '';
    let limitMB = 0;
    let printLabel = '';
    let revenue: number | undefined = undefined;

    if (onLogin.includes('#METADATA:')) {
        const match = onLogin.match(/#METADATA:([^\r\n]+)/);
        if (match) {
            comment = match[1];
        }
    }

    if (comment) {
        const parts = comment.split('|');
        const limitPart = parts.find((pt: string) => pt.trim().startsWith('LIMIT:'));
        if (limitPart) {
            limitMB = parseInt(limitPart.split(':')[1], 10) || 0;
        }
        const labelPart = parts.find((pt: string) => pt.trim().startsWith('PRINT_LABEL:'));
        if (labelPart) {
            printLabel = labelPart.split(':')[1]?.trim() || '';
        }
        const revPart = parts.find((pt: string) => pt.trim().startsWith('REVENUE:'));
        if (revPart) {
            const parsedRev = parseFloat(revPart.split(':')[1]);
            if (!isNaN(parsedRev)) revenue = parsedRev;
        }
    }

    if (revenue === undefined) {
        if (p.revenue != null && p.revenue !== '') {
            const parsed = parseFloat(String(p.revenue));
            if (!isNaN(parsed)) revenue = parsed;
        } else if (p.price != null && p.price !== '') {
            const parsed = parseFloat(String(p.price));
            if (!isNaN(parsed)) revenue = parsed;
        }
    }

    if (!limitMB && p['limit-bytes-total']) {
        const bytes = parseInt(p['limit-bytes-total'], 10) || 0;
        if (bytes > 0) {
            limitMB = Math.round(bytes / (1024 * 1024));
        }
    }

    if (onLogin) {
        const addDaysMatch = onLogin.match(/:local addDays (\d+);/);
        const addHoursMatch = onLogin.match(/:local addHours ([\d:]+);/);
        if (addDaysMatch && addHoursMatch) {
            const daysVal = parseInt(addDaysMatch[1], 10) || 0;
            const timeParts = addHoursMatch[1].split(':');
            const hoursVal = parseInt(timeParts[0], 10) || 0;
            const minsVal = parseInt(timeParts[1], 10) || 0;

            const vParts: string[] = [];
            if (daysVal > 0) vParts.push(`${daysVal}d`);
            if (hoursVal > 0) vParts.push(`${hoursVal}h`);
            if (minsVal > 0) vParts.push(`${minsVal}m`);
            validity = vParts.length > 0 ? vParts.join(' ') : 'unlimited';
        } else if (onLogin.includes('exp=unlimited') || (!onLogin.includes('kill_') && onLogin.length > 0)) {
            validity = 'unlimited';
        }
    }

    if (!validity && comment) {
        const parts = comment.split('|');
        const valPart = parts.find((pt: string) => pt.trim().startsWith('VALIDITY:'));
        if (valPart) {
            validity = valPart.split(':')[1]?.trim() || '';
        }
    }

    if (!validity && p['session-timeout']) {
        const st = String(p['session-timeout']).trim();
        if (st === '00:00:00' || st === '0' || st === '0s' || st === '0d') {
            validity = 'unlimited';
        } else {
            validity = st;
        }
    }

    if (!validity) {
        const matchVal = (p.name || '').match(/\b(\d+\s*[dhmwDHMW])\b/);
        if (matchVal) {
            validity = matchVal[1].toLowerCase();
        }
    }

    if (!validity) {
        validity = 'unlimited';
    }

    const cleanValidity = validity === '0d' || validity === '0h' || validity === '0m' ? 'unlimited' : validity;
    const isUnlimited = cleanValidity.toLowerCase() === 'unlimited' && (!limitMB || limitMB <= 0);

    return {
        name: p.name || '',
        validity: cleanValidity,
        limitMB,
        price: revenue,
        revenue,
        printLabel: printLabel || p.name || '',
        rateLimit: p['rate-limit'] || undefined,
        comment,
        isUnlimited,
        raw: p
    };
}

export function formatBytes(bytesVal?: string | number): string {
    if (!bytesVal && bytesVal !== 0) return '0 B';
    const bytes = typeof bytesVal === 'number' ? bytesVal : parseInt(String(bytesVal), 10);
    if (isNaN(bytes) || bytes <= 0) return '0 B';
    if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MB';
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return bytes + ' B';
}

export function parseRouterTimeToSeconds(timeStr?: string | null): number | null {
    if (!timeStr) return null;
    const s = timeStr.trim().toLowerCase();
    if (!s || s === '0' || s === '0s') return 0;

    let totalSec = 0;
    let matched = false;

    const dMatch = s.match(/(\d+)d/);
    if (dMatch) {
        totalSec += parseInt(dMatch[1], 10) * 86400;
        matched = true;
    }
    const hMatch = s.match(/(\d+)h/);
    if (hMatch) {
        totalSec += parseInt(hMatch[1], 10) * 3600;
        matched = true;
    }
    const mMatch = s.match(/(\d+)m/);
    if (mMatch) {
        totalSec += parseInt(mMatch[1], 10) * 60;
        matched = true;
    }
    const sMatch = s.match(/(\d+)s/);
    if (sMatch) {
        totalSec += parseInt(sMatch[1], 10);
        matched = true;
    }

    if (!matched && s.includes(':')) {
        const parts = s.replace(/.*d\s*/, '').split(':').map(p => parseInt(p, 10));
        if (parts.length === 3) {
            totalSec += (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
            matched = true;
        } else if (parts.length === 2) {
            totalSec += (parts[0] || 0) * 60 + (parts[1] || 0);
            matched = true;
        }
    }

    return matched ? totalSec : null;
}

export function formatTimeRemaining(seconds?: number | null): string | null {
    if (seconds == null || isNaN(seconds)) return null;
    if (seconds <= 0) return '0s';
    const days = Math.floor(seconds / 86400);
    const hrs = Math.floor((seconds % 86400) / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    if (days > 0) return `${days}d ${hrs}h`;
    if (hrs > 0) return `${hrs}h ${mins}m`;
    return `${mins}m`;
}

export function formatPriceBadge(priceVal: string | number | null | undefined): string {
    if (priceVal == null || priceVal === '') return '';
    const price = Number(priceVal);
    if (isNaN(price)) return String(priceVal);
    if (price >= 1000) {
        const kVal = price / 1000;
        return `${kVal % 1 === 0 ? kVal.toFixed(0) : kVal.toFixed(1).replace(/\.0$/, '')}k`;
    }
    return String(price);
}

