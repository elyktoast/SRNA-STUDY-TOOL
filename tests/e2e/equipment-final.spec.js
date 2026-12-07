const {test,expect}=require('@playwright/test');
const {clearAppState,seedSignedIn,waitForStudio,collectPageErrors}=require('./helpers');
const path='/equipment/final';
test.beforeEach(async({page})=>clearAppState(page));

test('Equipment course page links the active Final Exam',async({page})=>{
 await page.goto('/equipment/');
 const link=page.locator('a[href="final/"]');
 await expect(link).toBeVisible();
 await link.click();
 await expect(page).toHaveURL(/\/equipment\/final\/$/);
 await expect(page.locator('a[href="studio.html"]')).toBeVisible();
 await expect(page.locator('a[href="studio.html?mode=adaptive"]')).toBeVisible();
});

test('Final Exam Study Studio loads all 600 questions plus the AI board review source and grades a custom quiz',async({page})=>{
 const errors=collectPageErrors(page);
 await page.setViewportSize({width:1440,height:900});
 await seedSignedIn(page);await page.goto(path+'/studio.html');await waitForStudio(page);
 const loaded=await page.evaluate(()=>({total:ALL_BY_UID.size,ctx:window.MBU_CONTEXT.examId,uids:[...ALL_BY_UID.keys()].every(uid=>/^efb[1234]-/.test(uid)),images:[...ALL_BY_UID.values()].filter(q=>q.img).length}));
 expect(loaded).toEqual({total:649,ctx:'final',uids:true,images:43});
 await expect(page.locator('#studioTitle')).toHaveText('Final Exam Study Studio');
 await expect(page.locator('#topicChecks input[type="checkbox"]').first()).toBeVisible();
 await page.locator('[data-exam2-count="10"]').click();
 await expect(page.locator('#count')).toHaveValue('10');
 await page.evaluate(async()=>{await startMode('custom')});
 await expect(page.locator('#quiz')).toBeVisible();
 await page.locator('#opts button').first().click();
 await page.locator('#submit').click();
 await expect(page.locator('#fbText')).toContainText(/Correct|Incorrect/);
 await expect(page.locator('#fbCitation')).toContainText(/\(20\d\d\)\..*\b(?:Ch|Appendix) \w+/);
 const stored=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.includes('equipment_final')));
 expect(stored.length).toBeGreaterThan(0);
 expect(errors).toEqual([]);
});

test('Legacy Final bank URL redirects to Study Studio',async({page})=>{
 await page.goto(path+'/bank.html');
 await expect(page).toHaveURL(/\/equipment\/final\/studio\.html/);
});

test('Final Exam image questions render their figure in the Studio',async({page})=>{
 const errors=collectPageErrors(page);
 await seedSignedIn(page);await page.goto(path+'/studio.html');await waitForStudio(page);
 const uid=await page.evaluate(()=>[...ALL_BY_UID.values()].find(q=>q.img).uid);
 await page.goto(path+'/studio.html?question='+encodeURIComponent(uid));await waitForStudio(page);
 await expect(page.locator('#quiz')).toBeVisible();
 const img=page.locator('#quiz img').first();await expect(img).toBeVisible();
 expect(await img.evaluate(el=>el.naturalWidth)).toBeGreaterThan(300);
 expect(errors).toEqual([]);
});
