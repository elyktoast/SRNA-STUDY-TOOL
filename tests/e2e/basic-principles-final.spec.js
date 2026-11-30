const {test,expect}=require('@playwright/test');
const {clearAppState,seedSignedIn,waitForStudio,collectPageErrors}=require('./helpers');
const path='/basic-principles/final';
test.beforeEach(async({page})=>clearAppState(page));

test('Basic Principles course page links the active Final Exam',async({page})=>{
 await page.goto('/basic-principles/');
 const link=page.locator('a[href="final/"]');
 await expect(link).toBeVisible();
 await link.click();
 await expect(page).toHaveURL(/\/basic-principles\/final\/$/);
 await expect(page.locator('a[href="studio.html"]')).toBeVisible();
 await expect(page.locator('a[href="studio.html?mode=adaptive"]')).toBeVisible();
});

test('Basic Principles Final Study Studio loads all 500 questions and grades a custom quiz',async({page})=>{
 const errors=collectPageErrors(page);
 await page.setViewportSize({width:1440,height:900});
 await seedSignedIn(page);await page.goto(path+'/studio.html');await waitForStudio(page);
 const loaded=await page.evaluate(()=>({total:ALL_BY_UID.size,ctx:window.MBU_CONTEXT.examId,course:window.MBU_CONTEXT.courseId,uids:[...ALL_BY_UID.keys()].every(uid=>/^bpf-/.test(uid)),images:[...ALL_BY_UID.values()].filter(q=>q.img).length}));
 expect(loaded).toEqual({total:500,ctx:'final',course:'basic-principles',uids:true,images:17});
 await expect(page.locator('#studioTitle')).toHaveText('Final Exam Study Studio');
 await expect(page.locator('#topicChecks input[type="checkbox"]').first()).toBeVisible();
 await page.locator('[data-exam2-count="10"]').click();
 await expect(page.locator('#count')).toHaveValue('10');
 await page.evaluate(async()=>{await startMode('custom')});
 await expect(page.locator('#quiz')).toBeVisible();
 await page.locator('#opts button').first().click();
 await page.locator('#submit').click();
 await expect(page.locator('#fbText')).toContainText(/Correct|Incorrect/);
 await expect(page.locator('#fbCitation')).toContainText(/\(20\d\d\)\..*\bCh \w+/);
 const stored=await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.includes('basic-principles_final')));
 expect(stored.length).toBeGreaterThan(0);
 expect(errors).toEqual([]);
});

test('Legacy Basic Principles Final bank URL redirects to Study Studio',async({page})=>{
 await page.goto(path+'/bank.html');
 await expect(page).toHaveURL(/\/basic-principles\/final\/studio\.html/);
});

test('Basic Principles Final image questions render their figure',async({page})=>{
 const errors=collectPageErrors(page);
 await seedSignedIn(page);await page.goto(path+'/studio.html');await waitForStudio(page);
 const uid=await page.evaluate(()=>[...ALL_BY_UID.values()].find(q=>q.img).uid);
 await page.goto(path+'/studio.html?question='+encodeURIComponent(uid));await waitForStudio(page);
 await expect(page.locator('#quiz')).toBeVisible();
 const img=page.locator('#quiz img').first();await expect(img).toBeVisible();
 expect(await img.evaluate(el=>el.naturalWidth)).toBeGreaterThan(300);
 expect(errors).toEqual([]);
});
