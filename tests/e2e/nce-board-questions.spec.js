const {test,expect}=require('@playwright/test');
const {clearAppState,seedSignedIn,waitForStudio,collectPageErrors}=require('./helpers');
test.beforeEach(async({page})=>clearAppState(page));

test('Home page NCE Board Questions card opens Study Studio directly',async({page})=>{
 await page.goto('/');
 await expect(page.locator('a[href="nce/board-questions/studio.html"]')).toBeVisible();
});

test('NCE Board Questions Study Studio loads every question by NCE domain and grades a quiz',async({page})=>{
 const errors=collectPageErrors(page);
 await page.setViewportSize({width:1440,height:900});
 await seedSignedIn(page);await page.goto('/nce/board-questions/studio.html');await waitForStudio(page);
 const loaded=await page.evaluate(()=>({total:ALL_BY_UID.size,ctx:window.MBU_CONTEXT.examId,course:window.MBU_CONTEXT.courseId,uids:[...ALL_BY_UID.keys()].every(uid=>/^nce1-/.test(uid))}));
 expect(loaded).toEqual({total:160,ctx:'board-questions',course:'nce',uids:true});
 await expect(page.locator('#studioTitle')).toHaveText('NCE Board Questions Study Studio');
 await expect(page.locator('#topicChecks input[type="checkbox"]')).toHaveCount(4);
 await page.locator('[data-exam2-count="10"]').click();
 await page.evaluate(async()=>{await startMode('custom')});
 await expect(page.locator('#quiz')).toBeVisible();
 await page.locator('#opts button').first().click();
 await page.locator('#submit').click();
 await expect(page.locator('#fbText')).toContainText(/Correct|Incorrect/);
 expect(errors).toEqual([]);
});
