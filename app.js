// ═══════════════════════════════════════════════════════════════
//  DeFreelance — app.js
//  Updated to match stack-safe FreelanceEscrow.sol
// ═══════════════════════════════════════════════════════════════

let provider, signer, userAddress;
let selectedRating = 0;
let currentJobId = null;

// ── ABI (matches stack-safe FreelanceEscrow.sol) ──
const ABI = [
    // Registration
    "function registerUser(string name)",

    // Job lifecycle
    "function createJob(tuple(string title, string scope, address freelancer, address arbitrator, uint256[] amounts, string[] descs) p) payable returns (uint256)",
    "function cancelJob(uint256 jid)",

    // Milestones
    "function startMilestone(uint256 jid, uint256 mid)",
    "function submitMilestone(uint256 jid, uint256 mid, string hash, uint256 reviewDays)",
    "function approveMilestone(uint256 jid, uint256 mid)",
    "function timeoutRelease(uint256 jid, uint256 mid)",
    "function extendReviewWindow(uint256 jid, uint256 mid, uint256 extra)",

    // Disputes & Rating
    "function raiseDispute(uint256 jid, uint256 mid, string evidence)",
    "function resolveDispute(uint256 jid, uint256 mid, uint8 v, uint256 splitPct)",
    "function rateCounterparty(uint256 jid, uint256 score)",

    // Admin
    "function setFeePercent(uint256 bps)",
    "function addArbitrator(address a)",
    "function removeArbitrator(address a)",
    "function banUser(address u)",
    "function unbanUser(address u)",
    "function togglePause()",
    "function withdrawFees(address to)",

    // View — Job (split into 3 narrow getters)
    "function getJobCore(uint256 jid) view returns (uint256 jobId, address client, address freelancer, address arbitrator, uint8 state)",
    "function getJobFinances(uint256 jid) view returns (uint256 totalBudget, uint256 platformFee, uint256 escrowBalance, uint256 releasedAmount, uint256 milestoneCount)",
    "function getJobMeta(uint256 jid) view returns (string title, string scopeHash, bool clientRated, bool freelancerRated)",

    // View — Milestones
    "function getMilestones(uint256 jid) view returns (tuple(uint256 id, string description, uint256 amount, uint8 state, string deliverableHash, uint256 reviewDeadline)[])",

    // View — User (split into 3 narrow getters)
    "function getUserBasic(address u) view returns (string name, bool isRegistered, bool isBanned)",
    "function getUserActivity(address u) view returns (uint256 jobsClient, uint256 jobsFL, uint256 earned, uint256 spent)",
    "function getUserReputation(address u) view returns (uint256 dWon, uint256 dLost, uint256 ratingScore, uint256 ratingCount)",

    // View — Misc
    "function isArbitrator(address a) view returns (bool)",
    "function getPlatformStats() view returns (uint256, uint256, uint256, uint256)",
    "function calculateFee(uint256 msTotal) view returns (uint256 fee, uint256 total)",
    "function admin() view returns (address)",
    "function paused() view returns (bool)",
    "function feeBasisPoints() view returns (uint256)",
    "function nextJobId() view returns (uint256)",
    "function accumulatedFees() view returns (uint256)"
];

const STATE_MAP = ["PENDING","IN_PROGRESS","SUBMITTED","APPROVED","PAID","DISPUTED","RESOLVED"];
const JOB_STATE_MAP = ["ACTIVE","COMPLETED","CANCELLED"];

// ═══════════════════════════════════════════════════════════════
//  HELPERS
// ═══════════════════════════════════════════════════════════════

function $(id) { return document.getElementById(id); }
function fmt(addr) { return addr ? addr.substring(0,6) + '...' + addr.substring(addr.length-4) : '—'; }
function hide(el) { if (typeof el === 'string') el = $(el); el?.classList.add('hidden'); }
function show(el) { if (typeof el === 'string') el = $(el); el?.classList.remove('hidden'); }

function toast(title, msg, type='info') {
    const t = document.createElement('div');
    t.className = 'toast' + (type === 'error' ? ' error' : type === 'success' ? ' success' : '');
    t.innerHTML = `<div class="toast-title" style="color:${type==='error'?'var(--rose)':type==='success'?'var(--emerald)':'var(--violet)'}">${title}</div><div class="toast-msg">${msg}</div><div class="toast-progress"></div>`;
    $('toasts').appendChild(t);
    setTimeout(() => t.remove(), 5200);
}

const CONTRACT_ADDRESS = "0xA327f794B7A96006Fc61328336830eBfbe31293a";

function getContract() {
    if (!signer) { toast('Error', 'Connect wallet first', 'error'); throw new Error('No signer'); }
    return new ethers.Contract(CONTRACT_ADDRESS, ABI, signer);
}

// ═══════════════════════════════════════════════════════════════
//  WALLET CONNECTION & ROLE DETECTION
// ═══════════════════════════════════════════════════════════════

async function connectWallet() {
    if (typeof window.ethereum === 'undefined') {
        toast('MetaMask Missing', 'Install MetaMask to use this DApp.', 'error');
        return;
    }
    try {
        provider = new ethers.BrowserProvider(window.ethereum);
        await provider.send("eth_requestAccounts", []);
        signer = await provider.getSigner();
        userAddress = await signer.getAddress();
        const network = await provider.getNetwork();

        $('connectBtn').innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg> ${fmt(userAddress)}`;
        const nb = $('networkBadge');
        nb.textContent = network.name || `Chain ${network.chainId}`;
        nb.classList.add('connected');

        hide('heroCTA');
        toast('Connected', `Wallet ${fmt(userAddress)} on ${network.name}`, 'success');

        await detectRole();
        await refreshPlatformStats();

        window.ethereum.on('accountsChanged', async (accs) => {
            if (accs.length === 0) return location.reload();
            userAddress = accs[0];
            signer = await provider.getSigner();
            $('connectBtn').innerHTML = `✓ ${fmt(userAddress)}`;
            await detectRole();
        });
    } catch (e) {
        toast('Connection Error', e.message, 'error');
    }
}

async function detectRole() {
    if (!signer) return;

    try {
        const contract = getContract();

        // Split calls instead of single getUserProfile
        const basic = await contract.getUserBasic(userAddress);
        const activity = await contract.getUserActivity(userAddress);
        const rep = await contract.getUserReputation(userAddress);

        const isAdmin = (await contract.admin()).toLowerCase() === userAddress.toLowerCase();
        const isArb = await contract.isArbitrator(userAddress);

        const rb = $('roleBadge');
        show(rb);

        hide('registerBanner'); hide('bannedBanner'); hide('mainApp');

        if (basic.isBanned) {
            rb.className = 'role-badge banned'; rb.textContent = 'BANNED';
            show('bannedBanner');
            return;
        }

        if (!basic.isRegistered) {
            rb.className = 'role-badge'; rb.textContent = 'UNREGISTERED';
            rb.style.background = 'rgba(100,116,139,0.2)'; rb.style.color = '#94a3b8'; rb.style.border = '1px solid rgba(100,116,139,0.3)';
            show('registerBanner');
            return;
        }

        show('mainApp');

        if (isAdmin) {
            rb.className = 'role-badge admin'; rb.textContent = 'ADMIN';
            show('adminTab');
            $('dashRole').textContent = 'Admin';
            await refreshAdminPanel();
        } else {
            hide('adminTab');
            if (isArb) {
                rb.className = 'role-badge arbitrator'; rb.textContent = 'ARBITRATOR';
                $('dashRole').textContent = 'Arbitrator';
            } else {
                rb.className = 'role-badge registered'; rb.textContent = 'REGISTERED';
                $('dashRole').textContent = 'User';
            }
        }

        // Dashboard stats from split getters
        $('dashJobsClient').textContent = activity.jobsClient.toString();
        $('dashJobsFL').textContent = activity.jobsFL.toString();
        $('dashEarned').textContent = ethers.formatEther(activity.earned) + ' ETH';
        $('dashSpent').textContent = ethers.formatEther(activity.spent) + ' ETH';

        if (Number(rep.ratingCount) > 0) {
            const avg = (Number(rep.ratingScore) / Number(rep.ratingCount)).toFixed(1);
            $('dashRating').textContent = `${avg} / 5.0 ★`;
        } else {
            $('dashRating').textContent = 'No ratings yet';
        }

    } catch (e) {
        console.error('Role detection error:', e);
        toast('Contract Error', 'Make sure you are on the Sepolia network! The contract may not exist on your current chain.', 'error');
    }
}

// ═══════════════════════════════════════════════════════════════
//  TAB SWITCHING
// ═══════════════════════════════════════════════════════════════

function switchTab(tabId) {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    document.querySelector(`.tab[data-tab="${tabId}"]`)?.classList.add('active');
    $(tabId)?.classList.add('active');
}

// ═══════════════════════════════════════════════════════════════
//  PLATFORM STATS
// ═══════════════════════════════════════════════════════════════

async function refreshPlatformStats() {
    try {
        const contract = getContract();
        const [jobs, escrowed, fees, feePct] = await contract.getPlatformStats();
        $('statJobs').textContent = jobs.toString();
        $('statEscrowed').textContent = ethers.formatEther(escrowed) + ' ETH';
        $('statFee').textContent = (Number(feePct) / 100).toFixed(1) + '%';
    } catch (e) { /* silent if no contract */ }
}

// ═══════════════════════════════════════════════════════════════
//  REGISTRATION
// ═══════════════════════════════════════════════════════════════

async function registerUser() {
    try {
        const name = $('regName').value.trim();
        if (!name) { toast('Error', 'Enter a display name', 'error'); return; }
        const contract = getContract();
        toast('Pending', 'Confirm in MetaMask...');
        const tx = await contract.registerUser(name);
        toast('Sent', 'Waiting for confirmation...');
        await tx.wait();
        toast('Registered!', `Welcome, ${name}!`, 'success');
        await detectRole();
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  CREATE JOB
// ═══════════════════════════════════════════════════════════════

document.addEventListener('input', (e) => {
    if (e.target.classList.contains('ms-amt') || e.target.classList.contains('ms-desc')) {
        updateFeeCalc();
    }
});

function updateFeeCalc() {
    let sum = 0;
    document.querySelectorAll('.ms-amt').forEach(el => sum += Number(el.value) || 0);
    const feePct = 250;
    const fee = sum * feePct / 10000;
    $('calcTotal').textContent = sum.toFixed(6) + ' ETH';
    $('calcFee').textContent = fee.toFixed(6) + ' ETH';
    $('calcTotalPay').textContent = (sum + fee).toFixed(6) + ' ETH';
}

function addMilestoneInput() {
    const container = $('milestoneInputs');
    const div = document.createElement('div');
    div.className = 'milestone-input form-row';
    div.style.cssText = 'grid-template-columns:2fr 1fr;margin-bottom:0.8rem;';
    div.innerHTML = `<input type="text" class="ms-desc" placeholder="Milestone description"><input type="number" class="ms-amt" placeholder="Amount (ETH)" step="0.001" value="0.01">`;
    container.appendChild(div);
    updateFeeCalc();
}

async function createJobTx() {
    try {
        const contract = getContract();
        const title = $('newTitle').value.trim();
        const scope = $('newScope').value.trim() || "N/A";
        const fl = $('newFL').value.trim();
        const arb = $('newArb').value.trim();

        if (!title) throw new Error('Job title is required');
        if (!fl || !ethers.isAddress(fl)) throw new Error('Valid Freelancer address is required');
        if (!arb || !ethers.isAddress(arb)) throw new Error('Valid Arbitrator address is required');

        const descs = [], amts = [];
        let total = 0n;
        document.querySelectorAll('.milestone-input').forEach(row => {
            const d = row.querySelector('.ms-desc').value;
            const a = row.querySelector('.ms-amt').value;
            if (d && a) {
                descs.push(d);
                const wei = ethers.parseEther(a);
                amts.push(wei);
                total += wei;
            }
        });
        if (descs.length === 0) throw new Error('Add at least 1 milestone');

        const [fee] = await contract.calculateFee(total);
        const totalPay = total + fee;

        toast('Pending', 'Confirm in MetaMask — sending ' + ethers.formatEther(totalPay) + ' ETH');
        const tx = await contract.createJob(
            [title, scope, fl, arb, amts, descs],
            { value: totalPay }
        );
        toast('Sent', 'Mining...');
        const receipt = await tx.wait();
        toast('Job Created!', `Tx: ${fmt(receipt.hash)}`, 'success');
        await refreshPlatformStats();
    } catch (e) { toast('Tx Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  LOAD JOB & MILESTONES
// ═══════════════════════════════════════════════════════════════

async function loadJob() {
    try {
        const contract = getContract();
        const jid = $('loadJobId').value;
        currentJobId = jid;

        // Split calls instead of single getJobDetails
        const core = await contract.getJobCore(jid);
        const fin  = await contract.getJobFinances(jid);
        const meta = await contract.getJobMeta(jid);

        if (core.client === ethers.ZeroAddress) throw new Error('Job not found');

        show('jobArea');
        $('jobIdDisplay').textContent = `#${core.jobId}`;
        $('jobTitle').textContent = meta.title;
        $('jobEscrow').textContent = ethers.formatEther(fin.escrowBalance) + ' ETH';
        $('jobReleased').textContent = ethers.formatEther(fin.releasedAmount) + ' ETH';
        $('jobFee').textContent = ethers.formatEther(fin.platformFee) + ' ETH';
        $('jobClient').textContent = fmt(core.client); $('jobClient').title = core.client;
        $('jobFL').textContent = fmt(core.freelancer); $('jobFL').title = core.freelancer;
        $('jobArb').textContent = fmt(core.arbitrator); $('jobArb').title = core.arbitrator;

        const js = JOB_STATE_MAP[Number(core.state)] || 'ACTIVE';
        const jb = $('jobStateBadge');
        jb.textContent = js;
        jb.className = 'badge ' + js.toLowerCase();

        // Progress ring
        const msList = await contract.getMilestones(jid);
        const doneCount = msList.filter(m => Number(m.state) === 4 || Number(m.state) === 6).length;
        const pct = msList.length > 0 ? Math.round((doneCount / msList.length) * 100) : 0;
        const circ = $('progressCircle');
        const offset = 339.29 - (339.29 * pct / 100);
        circ.style.strokeDashoffset = offset;
        $('progressText').textContent = pct + '%';

        // Build timeline
        const tl = $('milestoneTimeline');
        tl.innerHTML = '';
        const isClient = core.client.toLowerCase() === userAddress?.toLowerCase();
        const isFL = core.freelancer.toLowerCase() === userAddress?.toLowerCase();

        msList.forEach(m => {
            const st = STATE_MAP[m.state] || 'PENDING';
            const cls = st.toLowerCase().replace('_','');
            let actions = '';

            if (Number(core.state) === 0) { // ACTIVE
                if (st === 'PENDING' && isFL)
                    actions = `<button class="btn btn-success btn-sm" onclick="msTx(${jid},${m.id},'startMilestone')">▶ Start</button>`;
                else if (st === 'IN_PROGRESS' && isFL)
                    actions = `<input type="text" id="dlv_${m.id}" placeholder="Deliverable hash" style="width:140px;padding:4px 8px;font-size:12px"><button class="btn btn-sm" style="background:rgba(245,158,11,0.2);color:var(--amber);border-color:rgba(245,158,11,0.3)" onclick="submitMsTx(${jid},${m.id})">Submit</button><button class="btn btn-danger btn-sm" onclick="disputeTx(${jid},${m.id})">Dispute</button>`;
                else if (st === 'SUBMITTED' && isClient)
                    actions = `<button class="btn btn-success btn-sm" onclick="msTx(${jid},${m.id},'approveMilestone')">✓ Approve & Pay</button><button class="btn btn-danger btn-sm" onclick="disputeTx(${jid},${m.id})">Dispute</button>`;
                else if (st === 'SUBMITTED' && isFL)
                    actions = `<button class="btn btn-sm" onclick="msTx(${jid},${m.id},'timeoutRelease')">⏰ Claim Timeout</button>`;
            }

            const deadline = Number(m.reviewDeadline);
            let deadlineText = '';
            if (deadline > 0) {
                const d = new Date(deadline * 1000);
                deadlineText = `<span class="text-xs text-dim" style="margin-top:4px;display:block">Review deadline: ${d.toLocaleString()}</span>`;
            }

            tl.innerHTML += `
                <div class="timeline-item ${cls}">
                    <div class="ms-header">
                        <div>
                            <div class="ms-title">MS-${m.id}: ${m.description}</div>
                            <div class="ms-amount">${ethers.formatEther(m.amount)} ETH</div>
                            ${deadlineText}
                        </div>
                        <span class="badge ${cls}">${st}</span>
                    </div>
                    ${actions ? `<div class="ms-actions">${actions}</div>` : ''}
                </div>`;
        });

        // Show cancel if client and all PENDING
        const allPending = msList.every(m => Number(m.state) === 0);
        if (isClient && allPending && Number(core.state) === 0) show('cancelSection');
        else hide('cancelSection');

        // Show rating if has completed milestones
        const hasDone = msList.some(m => Number(m.state) === 4 || Number(m.state) === 6);
        const canRate = (isClient && !meta.clientRated) || (isFL && !meta.freelancerRated);
        if (hasDone && canRate) show('ratingSection');
        else hide('ratingSection');

        toast('Loaded', `Job #${jid} details loaded`, 'success');
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  MILESTONE TRANSACTIONS
// ═══════════════════════════════════════════════════════════════

async function msTx(jid, mid, fn) {
    try {
        const contract = getContract();
        toast('Pending', 'Confirm in MetaMask...');
        const tx = await contract[fn](jid, mid);
        await tx.wait();
        toast('Confirmed', `${fn} executed!`, 'success');
        loadJob();
    } catch (e) { toast('Tx Error', e.reason || e.message, 'error'); }
}

async function submitMsTx(jid, mid) {
    try {
        const hash = document.getElementById(`dlv_${mid}`)?.value || 'No deliverable';
        const contract = getContract();
        toast('Pending', 'Submitting work...');
        const tx = await contract.submitMilestone(jid, mid, hash, 5);
        await tx.wait();
        toast('Submitted!', 'Work submitted with 5-day review window', 'success');
        loadJob();
    } catch (e) { toast('Tx Error', e.reason || e.message, 'error'); }
}

async function disputeTx(jid, mid) {
    try {
        const contract = getContract();
        toast('Pending', 'Raising dispute...');
        const tx = await contract.raiseDispute(jid, mid, "Dispute raised via UI");
        await tx.wait();
        toast('Disputed', 'Dispute raised — awaiting arbitrator resolution', 'success');
        loadJob();
    } catch (e) { toast('Tx Error', e.reason || e.message, 'error'); }
}

async function cancelJobTx() {
    try {
        const contract = getContract();
        toast('Pending', 'Cancelling job...');
        const tx = await contract.cancelJob(currentJobId);
        await tx.wait();
        toast('Cancelled', 'Job cancelled, escrow refunded', 'success');
        loadJob();
    } catch (e) { toast('Tx Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  RATING
// ═══════════════════════════════════════════════════════════════

function setRating(val) {
    selectedRating = val;
    document.querySelectorAll('#ratingStars .star').forEach(s => {
        s.classList.toggle('filled', Number(s.dataset.v) <= val);
    });
}

async function submitRating() {
    if (!selectedRating || !currentJobId) return;
    try {
        const contract = getContract();
        toast('Pending', `Rating ${selectedRating}/5...`);
        const tx = await contract.rateCounterparty(currentJobId, selectedRating);
        await tx.wait();
        toast('Rated!', `You gave ${selectedRating}/5 stars`, 'success');
        loadJob();
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  DISPUTE RESOLUTION
// ═══════════════════════════════════════════════════════════════

async function resolveDisputeTx() {
    try {
        const contract = getContract();
        const jid = $('dJobId').value;
        const mid = $('dMsId').value;
        const v = $('dVerdict').value;
        const split = $('dSplit').value;
        toast('Pending', 'Resolving dispute...');
        const tx = await contract.resolveDispute(jid, mid, v, split);
        await tx.wait();
        toast('Resolved', 'Dispute resolved!', 'success');
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  REPUTATION LOOKUP
// ═══════════════════════════════════════════════════════════════

async function lookupReputation() {
    try {
        const addr = $('repAddr').value.trim();
        if (!addr) return;
        const contract = getContract();

        // Split calls instead of single getUserProfile
        const basic = await contract.getUserBasic(addr);
        const activity = await contract.getUserActivity(addr);
        const rep = await contract.getUserReputation(addr);
        const isArb = await contract.isArbitrator(addr);

        if (!basic.isRegistered) { toast('Not Found', 'Address is not registered', 'error'); hide('repResult'); return; }

        show('repResult');
        $('repName').textContent = basic.name;
        $('repJC').textContent = activity.jobsClient.toString();
        $('repJF').textContent = activity.jobsFL.toString();
        $('repEarned').textContent = ethers.formatEther(activity.earned) + ' ETH';
        $('repSpent').textContent = ethers.formatEther(activity.spent) + ' ETH';
        $('repDW').textContent = rep.dWon.toString();
        $('repDL').textContent = rep.dLost.toString();

        // Stars
        const rc = Number(rep.ratingCount);
        let starsHtml = '';
        if (rc > 0) {
            const avg = Number(rep.ratingScore) / rc;
            for (let i = 1; i <= 5; i++)
                starsHtml += `<span class="star ${i <= Math.round(avg) ? 'filled' : ''}">★</span>`;
            starsHtml += `<span class="rating-text">${avg.toFixed(1)} / 5.0 (${rc} reviews)</span>`;
        } else {
            starsHtml = '<span class="text-sm text-muted">No ratings yet</span>';
        }
        $('repStars').innerHTML = `<div class="stars">${starsHtml}</div>`;

        // Status badges
        $('repStatus').textContent = basic.isBanned ? 'BANNED' : 'ACTIVE';
        $('repStatus').className = 'badge ' + (basic.isBanned ? 'cancelled' : 'active');

        const ab = $('repArbBadge');
        if (isArb) { ab.textContent = 'ARBITRATOR'; ab.className = 'badge resolved'; show(ab); }
        else hide(ab);

    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

// ═══════════════════════════════════════════════════════════════
//  ADMIN PANEL
// ═══════════════════════════════════════════════════════════════

async function refreshAdminPanel() {
    try {
        const c = getContract();
        const [jobs, escrowed, fees, feePct] = await c.getPlatformStats();
        const isPaused = await c.paused();
        $('admJobs').textContent = jobs.toString();
        $('admEscrowed').textContent = ethers.formatEther(escrowed) + ' ETH';
        $('admFees').textContent = ethers.formatEther(fees) + ' ETH';
        $('admPaused').textContent = isPaused ? '⏸ PAUSED' : '✓ Active';
        $('admPaused').style.color = isPaused ? 'var(--rose)' : 'var(--emerald)';
        $('admFeeBps').value = Number(feePct);
        $('pauseBtn').textContent = isPaused ? '▶ Unpause Contract' : '⏸ Pause Contract';
    } catch (e) { /* silent */ }
}

async function setFeeTx() {
    try {
        const c = getContract();
        const bps = $('admFeeBps').value;
        toast('Pending', `Setting fee to ${bps} bps...`);
        const tx = await c.setFeePercent(bps);
        await tx.wait();
        toast('Updated', `Fee set to ${(bps/100).toFixed(1)}%`, 'success');
        refreshAdminPanel(); refreshPlatformStats();
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

async function addArbTx() {
    try {
        const c = getContract(); const addr = $('admArbAddr').value.trim();
        if (!addr || !ethers.isAddress(addr)) throw new Error('Valid address is required');
        toast('Pending', 'Whitelisting arbitrator...');
        const tx = await c.addArbitrator(addr);
        await tx.wait();
        toast('Added', `${fmt(addr)} is now an arbitrator`, 'success');
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

async function removeArbTx() {
    try {
        const c = getContract(); const addr = $('admArbAddr').value.trim();
        if (!addr || !ethers.isAddress(addr)) throw new Error('Valid address is required');
        const tx = await c.removeArbitrator(addr);
        await tx.wait();
        toast('Removed', `${fmt(addr)} arbitrator status revoked`, 'success');
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

async function banUserTx() {
    try {
        const c = getContract(); const addr = $('admUserAddr').value.trim();
        if (!addr || !ethers.isAddress(addr)) throw new Error('Valid address is required');
        toast('Pending', 'Banning user...');
        const tx = await c.banUser(addr);
        await tx.wait();
        toast('Banned', `${fmt(addr)} has been banned`, 'success');
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

async function unbanUserTx() {
    try {
        const c = getContract(); const addr = $('admUserAddr').value.trim();
        if (!addr || !ethers.isAddress(addr)) throw new Error('Valid address is required');
        const tx = await c.unbanUser(addr);
        await tx.wait();
        toast('Unbanned', `${fmt(addr)} has been unbanned`, 'success');
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

async function togglePauseTx() {
    try {
        const c = getContract();
        toast('Pending', 'Toggling pause state...');
        const tx = await c.togglePause();
        await tx.wait();
        toast('Done', 'Pause state toggled', 'success');
        refreshAdminPanel();
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

async function withdrawFeesTx() {
    try {
        const c = getContract();
        toast('Pending', 'Withdrawing fees to your address...');
        const tx = await c.withdrawFees(userAddress);
        await tx.wait();
        toast('Withdrawn', 'Fees sent to your wallet', 'success');
        refreshAdminPanel();
    } catch (e) { toast('Error', e.reason || e.message, 'error'); }
}

// Initial fee calc
updateFeeCalc();
