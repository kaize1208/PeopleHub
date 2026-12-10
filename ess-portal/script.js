// ==========================================
// 1. 背景图自动轮播 (全站通用)
// ==========================================
let currentBg = 0;
const bgSlides = document.querySelectorAll('.bg-slide');

if (bgSlides.length > 0) {
    setInterval(() => {
        bgSlides[currentBg].classList.remove('active');
        currentBg = (currentBg + 1) % bgSlides.length;
        bgSlides[currentBg].classList.add('active');
    }, 5000); // 每 4 秒切换一次
}

// ==========================================
// 2. 登录页的分屏动画触发
// ==========================================
function triggerSlider(event) {
    event.preventDefault(); // 阻止立即跳转
    const container = document.querySelector('.split-container');
    
    // 添加 active 类，CSS 会在 0.8 秒内把图片拉出来
    container.classList.add('active'); 
    
    // 动画播完后，真正跳转到注册页
    setTimeout(() => {
        window.location.href = 'register.html';
    }, 800); 
}

// ==========================================
// 3. 注册页：根据选择改变图片位置 (左/右)
// ==========================================
function changeRoleImage() {
    const role = document.getElementById('reg-role').value;
    const imgPanel = document.getElementById('reg-image-panel');
    if (!imgPanel) return;
    
    if (role === 'hr') {
        // 如果是 HR，图片移到左边 (CSS 里 .left 的 order: -1 会生效)
        imgPanel.classList.add('left');
    } else {
        // 如果是 Employee，图片在右边
        imgPanel.classList.remove('left');
    }
}

// 页面加载时，自动检查一次
window.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('reg-role')) {
        changeRoleImage();
    }
});

// ==========================================
// 4. 你的原有登录/注册逻辑 (保留不变)
// ==========================================
function switchTab(portalType) {
    const tabs = document.querySelectorAll('.tab-btn');
    const submitBtn = document.getElementById('submit-btn');
    tabs.forEach(tab => tab.classList.remove('active'));
    
    if (portalType === 'hr') {
        tabs[0].classList.add('active');
        if(submitBtn) submitBtn.innerText = 'Sign in to HR Portal';
    } else {
        tabs[1].classList.add('active');
        if(submitBtn) submitBtn.innerText = 'Sign in to Employee Portal';
    }
}

function togglePassword() {
    const passwordInput = document.getElementById('password');
    const icon = document.querySelector('.toggle-password');
    if (passwordInput.type === 'password') {
        passwordInput.type = 'text';
        icon.classList.replace('fa-eye-slash', 'fa-eye');
    } else {
        passwordInput.type = 'password';
        icon.classList.replace('fa-eye', 'fa-eye-slash');
    }
}

function handleLogin(event) {
    event.preventDefault(); 
    const staffId = document.getElementById('staff-id').value;
    const password = document.getElementById('password').value;
    const isHrTab = document.querySelectorAll('.tab-btn')[0].classList.contains('active');
    const selectedPortal = isHrTab ? 'hr' : 'employee';

    fetch(PH_ORIGIN + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ staffId, password, portal: selectedPortal })
    })
    .then(response => response.json().then(data => ({ status: response.status, body: data })))
    .then(res => {
        if (res.status === 200) {
            localStorage.setItem('loggedInUser', JSON.stringify(res.body.user));
            try { if (res.body.token) localStorage.setItem('phToken', res.body.token); } catch (e) {}
            alert(`✅ Login Successful! Welcome ${res.body.user.name}`);
            if (res.body.user.role === 'hr') window.location.href = "hr-home.html";
            else window.location.href = "employee-home.html"; // 或者你的员工主页
        } else {
            alert("❌ " + res.body.error);
        }
    })
    .catch(error => alert("无法连接到服务器！"));
}

function handleRegister(event) {
    event.preventDefault(); 
    const name = document.getElementById('reg-name').value;
    const email = document.getElementById('reg-email').value;
    const password = document.getElementById('reg-password').value;
    const role = document.getElementById('reg-role').value;
    const pdpaChecked = document.getElementById('pdpa-check').checked;

    if (!pdpaChecked) return alert("❌ You must agree to the PDPA Privacy Policy.");

    fetch(PH_ORIGIN + '/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, email, password, role })
    })
    .then(response => response.json().then(data => ({ status: response.status, body: data })))
    .then(res => {
        if (res.status === 200) {
            const staffId = res.body.user.staffId; // 由系统自动生成
            showAppPopup(`Role: ${role.toUpperCase()}
Your Staff ID is: ${staffId}
Please remember it - you need it to sign in.`, 'success', 'Registration Successful', () => { window.location.href = "login.html"; }); 
        } else {
            alert("❌ " + res.body.error);
        }
    })
    .catch(error => alert("无法连接到服务器！"));
}