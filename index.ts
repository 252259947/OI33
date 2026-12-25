import { Context } from 'hydrooj';
import { installEditorDraftBuildPlugin } from './editor-draft-build';
import { applyPatches } from './handler/patches';
import { apply as applyUser } from './handler/user';
import { apply as applyContent } from './handler/content';
import { apply as applyAdmin } from './handler/admin';
import { apply as applyProfile } from './handler/profile';
import { apply as applyJudgeMonitor } from './handler/judge-monitor';
import { apply as applyToken } from './handler/token';
import { apply as applyWiki } from './handler/wiki';
import { apply as applyPermissions } from './handler/permissions';
import { apply as applyOAuth } from './handler/oauth';
import { apply as applyCatCan } from './handler/cat-can';
import { apply as applyCatAccount } from './handler/cat-account';
import { apply as applySchoolCat } from './handler/school-cat';
import { apply as applyAi } from './handler/ai';
import { apply as applyModerate } from './handler/moderate';
import { apply as applyArticle } from './handler/article';
import { apply as applyBio } from './handler/bio';
import { apply as applyMeow } from './handler/meow';
import { apply as applyAchievement } from './handler/achievement';
import { apply as applyAuction } from './handler/auction';
import { apply as applyContract } from './handler/contract';
import { apply as applyContest } from './handler/contest';
import { apply as applyContestEditor } from './handler/contest-editor';
import { apply as applyTheme } from './handler/theme';
import { apply as applyHomepage } from './handler/homepage';
import { apply as applyEnrollment } from './handler/enrollment';
import { apply as applyEducation } from './handler/education';
import { apply as applyHomeworkAccess } from './handler/homework-access';
import { apply as applyRecentLearning } from './handler/recent-learning';
import { apply as applyEditorSettings } from './handler/editor-settings';
import { apply as applyTimedChallenge } from './handler/timed-challenge';
import { apply as applyAccountUsername } from './handler/account-username';
import { apply as applyStudentPicker } from './handler/student-picker';
import { apply as applyPersonalFiles } from './handler/personal-files';
import { apply as applyTrainingAccess } from './handler/training-access';
import { apply as applyTrainingProgress } from './handler/training-progress';
import { apply as applyScoreboardIdentity } from './handler/scoreboard-identity';
import { apply as applyMobileAccess } from './handler/mobile-access';
import { apply as applyAccountBatch } from './handler/account-batch';
import { backfillAllCatFood } from './model/user';
import { ensureModerationIndexes } from './model/moderate';
import { ensureArticleIndexes, ensureArticleNode } from './model/article';
import { ensureCatCanIndexes, ensureCurrentCatCanPrice } from './model/cat-can';
import { ensureCatAccountIndexes } from './model/cat-account';
import { ensureCatMapIndexes, recountSchoolCatTerritories } from './model/cat-map';
import { ensureSchoolCatIndexes, settleSchoolCatWeeklyRewards } from './model/school-cat';
import { ensureMeowIndexes } from './model/meow';
import { achievementEvaluateUser, ensureAchievementIndexes } from './model/achievement';
import { ensureAuctionIndexes } from './model/auction';
import { ensureContractIndexes } from './model/contract';
import { ensureLogIndexes } from './model/log';

let catCanTimer: NodeJS.Timeout | undefined;
let catCanMaintenanceRunning = false;
let schoolCatRewardRunning = false;

async function maintainCatCanMarket() {
    if (catCanMaintenanceRunning) return;
    catCanMaintenanceRunning = true;
    try {
        await ensureCurrentCatCanPrice();
    } finally {
        catCanMaintenanceRunning = false;
    }
}

async function maintainSchoolCatRewards() {
    if (schoolCatRewardRunning) return;
    schoolCatRewardRunning = true;
    try {
        const result = await settleSchoolCatWeeklyRewards(0);
        if (!result.newlyCompleted) return;
        for (let offset = 0; offset < result.awardedUids.length; offset += 20) {
            await Promise.all(result.awardedUids.slice(offset, offset + 20).map((uid) => (
                achievementEvaluateUser(uid, { ruleTypes: ['cat_can_balance'] })
                    .catch((e) => console.error('[oi33] weekly big-cat reward achievement evaluation failed:', e))
            )));
        }
        console.info(`[oi33] weekly big-cat reward ${result.period}: ${result.users} users, ${result.cans} cans`);
    } finally {
        schoolCatRewardRunning = false;
    }
}

export async function apply(ctx: Context) {
    installEditorDraftBuildPlugin();
    applyMobileAccess(ctx);
    applyPatches(ctx);
    applyTheme(ctx);
    await applyEnrollment(ctx);
    await applyEducation(ctx);
    applyHomeworkAccess(ctx);
    await applyRecentLearning(ctx);
    applyEditorSettings(ctx);
    applyTimedChallenge(ctx);
    applyAccountUsername(ctx);
    applyStudentPicker(ctx);
    applyPersonalFiles(ctx);
    applyTrainingAccess(ctx);
    applyTrainingProgress(ctx);
    applyScoreboardIdentity(ctx);
    await applyAccountBatch(ctx);
    applyHomepage(ctx);
    ctx.injectUI('UserDropdown', 'oi33_admin', {
        icon: 'crown',
        displayName: 'oi33_admin',
    }, (handler: any) => (handler.user.realname_flag || 0) >= 2);
    await applyUser(ctx);
    await applyContent(ctx);
    await applyAdmin(ctx);
    await applyProfile(ctx);
    await applyJudgeMonitor(ctx);
    await applyToken(ctx);
    await applyWiki(ctx);
    await applyPermissions(ctx);
    await applyOAuth(ctx);
    await applyCatCan(ctx);
    await applyCatAccount(ctx);
    await applySchoolCat(ctx);
    await applyAi(ctx);
    await applyModerate(ctx);
    await applyArticle(ctx);
    await applyBio(ctx);
    await applyMeow(ctx);
    await applyAchievement(ctx);
    await applyAuction(ctx);
    await applyContract(ctx);
    await applyContest(ctx);
    applyContestEditor(ctx);
    if (!process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0') {
        ctx.on('app/started', async () => {
            try {
                const result = await backfillAllCatFood();
                if (result.users) {
                    console.info(`[oi33] cat food backfill: ${result.users} users, ${result.amount} granted`);
                }
            } catch (e) {
                console.error('[oi33] cat food backfill failed:', e);
            }
            try {
                await ensureCatCanIndexes();
                await ensureCatAccountIndexes();
                await ensureSchoolCatIndexes();
                await ensureCatMapIndexes();
                // Territory counters are incrementally maintained. Recount
                // once at startup to repair the only remaining inconsistency
                // window: a process crash between a cell write and its delta.
                await recountSchoolCatTerritories();
                await ensureModerationIndexes();
                await ensureArticleIndexes();
                await ensureArticleNode('system');
                await ensureMeowIndexes();
                await ensureAchievementIndexes();
                await ensureAuctionIndexes();
                await ensureContractIndexes();
                await ensureLogIndexes();
                await maintainCatCanMarket();
                await maintainSchoolCatRewards().catch((e) => console.error('[oi33] weekly big-cat reward failed:', e));
                if (catCanTimer) clearInterval(catCanTimer);
                catCanTimer = setInterval(() => {
                    maintainCatCanMarket().catch((e) => console.error('[oi33] cat can maintenance failed:', e));
                    maintainSchoolCatRewards().catch((e) => console.error('[oi33] weekly big-cat reward failed:', e));
                }, 10 * 60 * 1000);
                catCanTimer.unref();
            } catch (e) {
                console.error('[oi33] cat can initialization failed:', e);
            }
        });
    }
}
